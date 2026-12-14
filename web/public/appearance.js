(() => {
    const key = 'dizquetv-theme'
    const themes = [
        { id: 'light', label: 'Light (classic)', scheme: 'light' },
        { id: 'dark', label: 'Dark', scheme: 'dark' },
        { id: 'system', label: 'System' },
    ]
    const root = document.documentElement
    const meta = document.querySelector('meta[name="color-scheme"]')
    const system = window.matchMedia('(prefers-color-scheme: dark)')
    let preference
    let frame

    function apply(id) {
        preference = themes.find(theme => theme.id === id) || themes[0]
        const resolved = preference.id === 'system'
            ? themes.find(theme => theme.id === (system.matches ? 'dark' : 'light')) : preference
        if (root.dataset.theme && root.dataset.theme !== resolved.id) {
            root.classList.add('theme-switching')
            cancelAnimationFrame(frame)
            frame = requestAnimationFrame(() => {
                frame = requestAnimationFrame(() => root.classList.remove('theme-switching'))
            })
        }
        meta.content = resolved.scheme
        root.dataset.theme = resolved.id
        root.dataset.themePreference = preference.id
    }

    function load() {
        try { apply(localStorage.getItem(key)) }
        catch { apply(null) }
    }

    load()
    system.addEventListener('change', () => {
        if (preference.id === 'system') apply('system')
    })
    window.addEventListener('storage', event => {
        if (!event.key || event.key === key) load()
    })
    window.dizqueTVAppearance = {
        themes, system,
        set(id) {
            apply(id)
            try { localStorage.setItem(key, preference.id) }
            catch { /* The theme still works for this page. */ }
        },
    }
})()
