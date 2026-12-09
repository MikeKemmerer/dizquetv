const assert = require('assert')
const fs = require('fs')
const path = require('path')
const vm = require('vm')

const source = fs.readFileSync(path.join(__dirname, '../web/app.js'), 'utf8')
const html = fs.readFileSync(path.join(__dirname, '../web/public/index.html'), 'utf8')

async function check(readyState, failure = false) {
    const root = { setAttribute(key, value) { this[key] = value } }
    let mounts = 0
    let listener
    let errors = 0
    vm.runInNewContext(source, {
        require(name) {
            assert.strictEqual(name, './vue/shell')
            return { mountShell(target) {
                assert.strictEqual(target, root)
                mounts++
                return failure ? Promise.reject(new Error('synthetic startup failure')) : Promise.resolve()
            } }
        },
        console: { error() { errors++ } },
        document: {
            readyState,
            getElementById(id) { assert.strictEqual(id, 'app'); return root },
            addEventListener(event, callback, options) {
                assert.strictEqual(event, 'DOMContentLoaded')
                assert.strictEqual(options.once, true)
                listener = callback
            }
        }
    })
    if (readyState === 'loading') {
        assert.strictEqual(mounts, 0)
        listener()
    } else {
        assert.strictEqual(listener, undefined)
    }
    await Promise.resolve()
    assert.strictEqual(mounts, 1)
    assert.strictEqual(errors, failure ? 1 : 0)
    if (failure) {
        assert.strictEqual(root.role, 'alert')
        assert.match(root.textContent, /Unable to start dizqueTV/)
    }
}

async function run() {
    const scripts = [...html.matchAll(/<script src="([^"]+)"><\/script>/g)].map(match => match[1])
    assert.deepStrictEqual(scripts, ['version.js', 'bundle.js'])
    const styles = [...html.matchAll(/<link[^>]+(?:href="([^"]+\.css)")/g)].map(match => match[1])
    assert.deepStrictEqual(styles, [
        'bootstrap-4.4.1-dist/css/bootstrap.min.css',
        'fontawesome-free-5.15.4-web/css/all.css', 'style.css', 'custom.css'
    ])
    assert.match(html, /<div id="app"><\/div>/)
    assert.match(html, /min-width: 340px/)
    assert(!/\bng-(app|view)\b|\bi18next}}/.test(html))
    for (const ready of ['loading', 'interactive', 'complete']) await check(ready)
    await check('loading', true)
    console.log('Vue entrypoint checks passed')
}

run().catch(error => { console.error(error); process.exitCode = 1 })
