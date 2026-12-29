// The agent in code.js: when it must ask first, and what it sends to the model.
// No command or file tool is run here; the tests only ask whether approval would be needed.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { REPO } = require('./helpers/electron');

// code.js keeps everything private, so the test copy hands out a few functions instead of starting the UI.
function loadAgent() {
    const src = fs.readFileSync(path.join(REPO, 'code.js'), 'utf8');
    const start = /\binit\(\);\s*\}\)\(\);\s*$/;
    assert.match(src, start, 'code.js no longer ends with init(); update this helper');
    // One stand-in for every page element; click handlers are kept so a test can press a button.
    const clicks = [];
    const element = {
        style: {}, dataset: {}, classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
        appendChild() {}, remove() {}, querySelector: () => element, querySelectorAll: () => [],
        addEventListener: (type, fn) => { if (type === 'click') clicks.push(fn); }
    };
    const window = { addEventListener() {} };
    const sandbox = {
        window, CSS: { escape: String }, console, setTimeout, clearTimeout, URL, TextDecoder, AbortController,
        localStorage: { getItem: () => null, setItem() {} },
        document: { getElementById: () => element, createElement: () => element, addEventListener() {} }
    };
    const exported = 'window.agent = { S, settings, newSession, needsApproval, askApproval, buildRequest, repairToolPairs, tokens, textToolCalls }; })();';
    vm.runInNewContext(src.replace(start, () => exported), sandbox, { filename: 'code.js' });
    const agent = window.agent;
    agent.S.session = agent.newSession('/project');
    agent.S.ws = { root: '/project', name: 'project' };
    agent.S.info = { platform: 'linux' };
    // Shows the approval question for a command and presses "Always allow".
    agent.alwaysAllow = (args) => {
        const answer = agent.askApproval(call('q', 'run_command', args), 'run_command', args, new AbortController().signal);
        clicks.at(-1)({ target: { closest: () => ({ dataset: { ans: 'always' } }) } });
        return answer;
    };
    return agent;
}
const call = (id, name, args) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });

test('commands and deletions need approval unless the user turned that off', async () => {
    const a = loadAgent();
    const asks = (name, args) => a.needsApproval(name, args || {});
    assert.equal(a.settings.mode, 'edits', 'default mode');
    assert.equal(asks('run_command', { command: 'npm test' }), true);
    assert.equal(asks('delete_file', { path: 'a.txt' }), true);
    assert.equal(asks('edit_file', { path: 'a.txt' }), false);
    assert.equal(asks('read_file', { path: 'a.txt' }), false);

    assert.equal(await a.alwaysAllow({ command: 'npm test' }), 'allow');
    assert.equal(asks('run_command', { command: 'npm test' }), false);
    assert.equal(asks('run_command', { command: 'git push' }), true);

    a.settings.mode = 'ask';
    for (const name of ['write_file', 'append_file', 'edit_file', 'delete_file']) assert.equal(asks(name), true, name);

    a.settings.mode = 'auto';
    assert.equal(asks('run_command', { command: 'git push' }), false);
});

test('a long chat is trimmed to fit, keeping the latest request and matched tool results', () => {
    const a = loadAgent();
    const msgs = a.S.session.messages;
    msgs.push({ role: 'user', content: 'FIRST request' });
    for (let i = 0; i < 150; i++) {
        msgs.push({ role: 'assistant', content: 'step ' + i, tool_calls: [call('c' + i, 'write_file', { path: 'f' + i, content: 'x'.repeat(4000) })] });
        msgs.push({ role: 'tool', tool_call_id: 'c' + i, content: 'y'.repeat(4000) });
    }
    msgs.push({ role: 'user', content: 'LATEST request' });
    const before = JSON.stringify(msgs);
    const budget = 16000;
    const { messages, tools } = a.buildRequest({ pid: 'openrouter', id: 'test' }, budget);

    const sent = messages.map((m) => (m.content || '') + (m.tool_calls ? JSON.stringify(m.tool_calls) : '')).concat(JSON.stringify(tools));
    assert.ok(sent.reduce((n, text) => n + a.tokens(text), 0) <= budget, 'request is over budget');
    assert.equal(messages[0].role, 'system');
    assert.equal(messages[1].content, 'FIRST request');
    assert.equal(messages.at(-1).content, 'LATEST request');
    const calls = messages.flatMap((m) => (m.tool_calls || []).map((c) => c.id));
    const results = messages.filter((m) => m.role === 'tool').map((m) => m.tool_call_id);
    assert.ok(calls.length > 0 && calls.length < 150, 'old steps were not dropped');
    assert.deepEqual([...results], [...calls]);
    messages.forEach((m) => (m.tool_calls || []).forEach((c) => JSON.parse(c.function.arguments)));
    assert.equal(JSON.stringify(msgs), before, 'the saved chat itself was changed');
});

test('stopping mid-step still leaves a result for every tool call', () => {
    const a = loadAgent();
    a.S.session.messages.push(
        { role: 'user', content: 'go' },
        { role: 'assistant', content: '', tool_calls: [call('a', 'read_file', {}), call('b', 'read_file', {})] },
        { role: 'tool', tool_call_id: 'a', content: 'ok' },
        { role: 'user', content: 'next' });
    a.repairToolPairs();
    assert.deepEqual([...a.S.session.messages].map((m) => m.tool_call_id || m.role), ['user', 'assistant', 'a', 'b', 'user']);
});

test('tool calls written as plain text are understood, and unknown tools are ignored', () => {
    const a = loadAgent();
    const names = (text) => [...a.textToolCalls(text)].map((c) => c.function.name);
    assert.deepEqual(names('<tool_call>{"name":"read_file","arguments":{"path":"a"}}</tool_call>'), ['read_file']);
    assert.deepEqual(names('<tool_call>{"name":"not_a_tool","arguments":{}}</tool_call>'), []);
    assert.deepEqual(names('Just an answer.'), []);
});
