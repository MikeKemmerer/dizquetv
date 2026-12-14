const { h, ref, onMounted, onBeforeUnmount } = require('vue')

module.exports = {
    setup() {
        const { themes, system, set } = window.dizqueTVAppearance
        const root = document.documentElement
        const active = ref(root.dataset.themePreference)
        const systemDark = ref(system.matches)
        const observer = new MutationObserver(() => { active.value = root.dataset.themePreference })
        const updateSystem = event => { systemDark.value = event.matches }
        onMounted(() => {
            observer.observe(root, { attributeFilter: ['data-theme-preference'] })
            system.addEventListener('change', updateSystem)
        })
        onBeforeUnmount(() => {
            observer.disconnect()
            system.removeEventListener('change', updateSystem)
        })
        return () => h('section', { class: 'appearance-settings mt-3' }, [
            h('label', { for: 'appearance-theme', class: 'd-block' }, 'Theme'),
            h('select', {
                id: 'appearance-theme', class: 'custom-select w-auto', value: active.value,
                'aria-describedby': 'appearance-theme-help', onChange: event => set(event.target.value),
            }, themes.map(({ id, label }) => h('option', { value: id, key: id },
                id === 'system' ? `System (currently ${systemDark.value ? 'dark' : 'light'})` : label))),
            h('p', { id: 'appearance-theme-help', class: 'text-muted mt-2' }, 'Applies to the whole site in this browser.'),
        ])
    },
}
