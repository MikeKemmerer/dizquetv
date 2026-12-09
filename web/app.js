const { mountShell } = require('./vue/shell')

function start() {
    const root = document.getElementById('app')
    mountShell(root).catch(error => {
        console.error('Unable to start dizqueTV', error)
        root.textContent = 'Unable to start dizqueTV. Please reload the page.'
        root.setAttribute('role', 'alert')
    })
}

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start, { once: true })
} else {
    start()
}
