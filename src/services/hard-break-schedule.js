const { planHardBreaks, transitionOnDemandBreakClock, recoverScheduledBreakClock,
    anchorScheduledBreakClock, anchorOnDemandBreakClock, MAX_HORIZON } = require('./hard-break-timeline');
const { createHardBreakProgramItem, selectHardBreakItem } = require('../helperFuncs');
const airingClock = require('./source-airing-clock');
const CHECKPOINT_INTERVAL = 5 * 60 * 1000;

function timeline(channel, state) {
    return {
        ...state.rules,
        finite: Boolean(state.generation),
        programs: channel.programs.map(program => program.isOffline || program.type === 'redirect'
            ? { duration: program.duration, isOffline: true } : program),
    };
}

function projectHardBreaks(channel, end) {
    const state = channel._hardBreaks;
    if (!state?.clock?.running) return null;
    return planHardBreaks({ ...timeline(channel, state), start: state.clock.at, end, cursor: state.clock.cursor });
}

function canReadHardBreaks(channel) {
    const state = channel._hardBreaks;
    return Boolean(state?.clock) && (state.generation
        ? state.generation === channel._sourceAutomation?.active?.id && airingClock.ownsPrograms(channel)
        : !channel._sourceAutomation?.enabled);
}

function nextScheduledCheckpoint(channel) {
    return !channel.onDemand?.isOnDemand && canReadHardBreaks(channel) && channel._hardBreaks.clock.running
        ? channel._hardBreaks.clock.at + CHECKPOINT_INTERVAL : Infinity;
}

function advanceClip(clip, elapsed) {
    if (!clip || elapsed >= clip.streamDuration) return undefined;
    return elapsed === 0 ? clip : { ...clip, start: clip.start + elapsed, streamDuration: clip.streamDuration - elapsed };
}

class HardBreakSchedule {
    constructor(channels, programPlayTime) {
        this.channels = channels;
        this.programPlayTime = programPlayTime;
    }

    configureSaved(number, expected, rules, settings) {
        return this.configure(number, expected, rules, { ...settings, derivePosition: true });
    }

    configure(number, expected, rules, { at, index, offset, running, ffmpegEnabled, forceDirectPlay, derivePosition }) {
        const now = at ?? this.channels.recovery.now();
        return this.channels.updateHardBreakState(number, expected, channel => {
            if (rules === null) return undefined;
            if (channel._generatedChannel) throw new RangeError('Scheduled breaks are not supported on generated channels.');
            if (ffmpegEnabled !== true || forceDirectPlay) {
                throw new RangeError('Scheduled breaks require compatible transcoding.');
            }
            const anchor = channel.onDemand?.isOnDemand ? anchorOnDemandBreakClock : anchorScheduledBreakClock;
            const clock = derivePosition ? anchor(channel, now) :
                { at, running, cursor: { index, offset, content: 0, breakRemaining: 0 } };
            if (!rules || !Array.isArray(rules.wallClock) || rules.wallClock.length > 32 ||
                rules.wallClock.some(rule => !rule || typeof rule !== 'object') || (!rules.wallClock.length && !rules.elapsedContent) ||
                !clock || typeof clock.running !== 'boolean' || (!clock.running && !channel.onDemand?.isOnDemand)) {
                throw new RangeError('Invalid hard break configuration.');
            }
            const { timeZone, wallClock, elapsedContent } = rules;
            const generation = channel._sourceAutomation?.enabled && !channel._sourceAutomation.active?.exhausted &&
                airingClock.ownsPrograms(channel)
                ? channel._sourceAutomation.active.id : undefined;
            if (channel._sourceAutomation?.enabled && !generation) {
                throw new RangeError('Scheduled breaks require an active followed-source generation.');
            }
            const state = {
                ...(generation ? { generation } : {}),
                rules: {
                    timeZone: wallClock.length ? timeZone : undefined,
                    wallClock: wallClock.map(({ minute, duration }) => ({ minute, duration })),
                    ...(elapsedContent ? { elapsedContent: {
                        interval: elapsedContent.interval, duration: elapsedContent.duration,
                    } } : {}),
                },
                clock,
            };
            planHardBreaks({ ...timeline(channel, state), start: clock.at, end: clock.at + 1, cursor: clock.cursor });
            return state;
        }, { configuration: true, clockNow: now });
    }

    recoverScheduled(number, expected, now) {
        return this.channels.updateHardBreakState(number, expected, channel => {
            const state = channel._hardBreaks;
            if (!state?.clock || channel.onDemand?.isOnDemand || !canReadHardBreaks(channel) || now <= state.clock.at) {
                return state;
            }
            const clock = recoverScheduledBreakClock(timeline(channel, state), state.clock, now);
            const clip = advanceClip(state.clip, now - state.clock.at);
            return { ...state, clock, clip };
        }, { clockNow: now });
    }

    async recoverAtStartup(now, accepting) {
        const numbers = await this.channels.channelDB.getAllChannelNumbers();
        for (const number of numbers) {
            if (!accepting()) return;
            const channel = await this.channels.channelDB.getChannel(number);
            if (!channel || !canReadHardBreaks(channel) || !channel._hardBreaks.clock.running) continue;
            const recovery = this.channels.recovery;
            const expected = { ...recovery.identity(channel), instance: recovery.instance };
            if (channel.onDemand?.isOnDemand) {
                await this.checkpoint(number, expected, channel._hardBreaks.clock.at, { running: false, shouldPause: accepting });
            } else {
                await this.recoverScheduled(number, expected, now);
            }
        }
    }

    async checkpoint(number, expected, now, { running, fillers = [], forPlayback = false, shouldPause, shouldPlay,
        scheduledTick = false }) {
        let selection = null;
        const channel = await this.channels.updateHardBreakState(number, expected, async current => {
            const state = current._hardBreaks;
            if (!state?.clock) return state;
            if (scheduledTick && nextScheduledCheckpoint(current) > now) return state;
            if (running && shouldPlay && !shouldPlay()) return state;
            if (!running && !current.onDemand?.isOnDemand) throw new RangeError('Cannot pause a scheduled channel.');
            if (!running && shouldPause && (!state.clock.running || !shouldPause())) return state;
            const rules = timeline(current, state);
            if (!current.onDemand?.isOnDemand && running && forPlayback && now < state.clock.at &&
                state.clock.at === Date.parse(current.startTime)) {
                selection = {
                    span: { kind: 'program', start: now, duration: Math.min(MAX_HORIZON, state.clock.at - now) },
                    lineup: null,
                };
                return state;
            }
            const at = !running && shouldPause ? Math.max(now, state.clock.at) : now;
            const { state: clock } = transitionOnDemandBreakClock(rules, state.clock, at, running);
            const elapsed = state.clock.running ? at - state.clock.at : 0;
            let clip = advanceClip(state.clip, elapsed);

            if (running && forPlayback) {
                const plan = { ...rules, start: now, cursor: clock.cursor };
                const [span] = planHardBreaks({ ...plan, end: now + MAX_HORIZON, firstOnly: true }).segments;
                let lineup = null;
                if (span.kind === 'break') {
                    if (!clock.cursor.breakRemaining) {
                        // Latch the new break without consuming its first millisecond.
                        const { cursor } = planHardBreaks({ ...plan, end: now + 1 });
                        clock.cursor = { ...cursor, breakRemaining: cursor.breakRemaining + 1 };
                    }
                    if (!clip) {
                        let eligible = fillers, selected;
                        for (;;) {
                            selected = selectHardBreakItem(this.programPlayTime, { ...current }, eligible, span.duration, now);
                            if (!selected.generatedClipId || !this.channels.assertGeneratedClips) break;
                            try {
                                await this.channels.assertGeneratedClips([selected]);
                                break;
                            } catch (error) {
                                if (error.code !== 'FILLER_CLIP_REMOVED') throw error;
                                eligible = eligible.map(list => ({ ...list, content: list.content.filter(
                                    item => item.generatedClipId !== selected.generatedClipId) }));
                            }
                        }
                        const serialized = JSON.stringify(selected);
                        if (Buffer.byteLength(serialized) > 8192) {
                            throw new RangeError('Scheduled break clip reference exceeds the storage limit.');
                        }
                        clip = JSON.parse(serialized);
                    }
                    lineup = clip;
                } else if (span.kind === 'program') {
                    const program = rules.programs[span.index];
                    if (!program.isOffline) lineup = createHardBreakProgramItem(program, span.offset, span.duration);
                }
                selection = { span: span.kind === 'hold' ? { ...span, duration: Math.min(span.duration, 2000) } : span, lineup };
            }
            if (clock.at === state.clock.at && clock.running === state.clock.running && clip === state.clip &&
                clock.cursor === state.clock.cursor) return state;
            return { ...state, clock, clip };
        }, { clockNow: now });
        return { channel, selection };
    }
}

module.exports = { HardBreakSchedule, projectHardBreaks, canReadHardBreaks, nextScheduledCheckpoint };
