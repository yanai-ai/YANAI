// Apply the saved (or default dark) appearance before first paint to avoid a flash.
(function () {
    function get(key) {
        try {
            if (window.yanaiNative) return window.yanaiNative.storageGet(key);
            return localStorage.getItem(key);
        } catch (e) { return null; }
    }
    var root = document.documentElement;
    try {
        var mode = get('yanai_color_mode') || 'dark';
        var dark = mode === 'dark' || (mode === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches);
        var tint = get('yanai_dark_tint') || 'black';
        root.classList.toggle('dark', dark);
        root.classList.add('dark-tint-' + tint);
        var fs = get('yanai_font_size');
        if (fs === 'small' || fs === 'large') root.classList.add('font-' + fs);
        var mw = get('yanai_msg_width');
        if (mw === 'narrow' || mw === 'wide') root.classList.add('msg-' + mw);
        var d = get('yanai_density');
        root.classList.add('density-' + (d === 'compact' ? 'compact' : 'comfortable'));
    } catch (e) {
        root.classList.add('dark', 'dark-tint-black');
    }
})();
