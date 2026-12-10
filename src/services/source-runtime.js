const { AsyncLocalStorage } = require('async_hooks');
const { FollowedSources } = require('./followed-sources');
const { SourceGenerations } = require('./source-generations');
const { SourceBackgroundWorker } = require('./source-background-worker');

class SourceRuntime {
    constructor({ channelService, onDemandService, resolveConnection, provider, timers }) {
        this.channels = channelService;
        this.ready = channelService.recovery.ready;
        this.accepting = true;
        this.started = false;
        this.context = new AsyncLocalStorage();
        this.pending = new Set();
        this.startWork = null;
        this.stopWork = null;
        this.followedSources = new FollowedSources({
            channelService, resolveConnection, provider, now: () => channelService.recovery.now(),
        });
        this.generations = new SourceGenerations({ channelService, onDemandService, resolveConnection, provider });
        for (const [service, methods] of [
            [this.followedSources, ['follow', 'setPaused', 'check', 'editorState']],
            [this.generations, ['configure', 'configurationState', 'prepare', 'forPlayback', 'tick', 'complete']],
        ]) {
            for (const name of methods) {
                const method = service[name].bind(service);
                service[name] = (...args) => this.run(() => method(...args));
            }
        }
        this.worker = new SourceBackgroundWorker({
            channelService, followedSources: this.followedSources, generations: this.generations, timers,
        });
    }

    run(action) {
        // Nested work belongs to its admitted operation, even while shutdown drains it.
        const owner = this.context.getStore();
        if (owner && owner.active) return action();
        if (!this.accepting) return Promise.reject(Object.assign(new Error('SOURCE_RUNTIME_STOPPING'), {
            code: 'SOURCE_RUNTIME_STOPPING',
        }));
        const scope = { active: true };
        const work = (async () => {
            await this.ready;
            return this.context.run(scope, action);
        })().finally(() => {
            scope.active = false;
            this.pending.delete(work);
        });
        this.pending.add(work);
        return work;
    }

    start() {
        if (!this.accepting) return Promise.reject(Object.assign(new Error('SOURCE_RUNTIME_STOPPING'), {
            code: 'SOURCE_RUNTIME_STOPPING',
        }));
        if (!this.startWork) {
            this.startWork = this.ready.then(() => {
                if (!this.accepting) return false;
                this.worker.start();
                this.started = true;
                return true;
            }).catch(error => {
                this.accepting = false;
                throw error;
            });
        }
        return this.startWork;
    }

    stop() {
        if (!this.stopWork) {
            this.accepting = false;
            this.started = false;
            this.stopWork = (async () => {
                await this.ready.catch(() => {});
                if (this.startWork) await this.startWork.catch(() => {});
                try { await this.worker.stop(); }
                finally {
                    while (this.pending.size) await Promise.allSettled([...this.pending]);
                    await this.channels.recovery.tail;
                }
            })();
        }
        return this.stopWork;
    }
}

module.exports = { SourceRuntime };
