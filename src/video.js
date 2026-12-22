const express = require('express')
const helperFuncs = require('./helperFuncs')
const FFMPEG = require('./ffmpeg')
const FFMPEG_TEXT = require('./ffmpegText')
const constants = require('./constants')
const fs = require('fs')
const ProgramPlayer = require('./program-player');
const channelCache  = require('./channel-cache')
const wereThereTooManyAttempts = require('./throttler');

module.exports = { router: video, shutdown: shutdown }
const { canReadHardBreaks } = require('./services/hard-break-schedule');

let StreamCount = 0;

let stopPlayback = false;
const MAX_REDIRECT_DEPTH = 16;
const MAX_EXACT_SESSIONS = 128;
const MAX_BOUNDARY_DELAY = 2000;

async function shutdown() {
    stopPlayback = true;
}

function video( channelService, fillerDB, db, programmingService, activeChannelService, programPlayTimeDB,
    hardBreakSchedule = null, generatedChannels = null ) {
    var router = express.Router()
    const exactSessions = new Map();
    const isLocal = req => req.socket?.localAddress && req.socket.localAddress === req.socket.remoteAddress;

    function serveGenerated(channel, res, audioOnly, ffmpegSettings) {
        if (!generatedChannels || audioOnly || ffmpegSettings.enableFFMPEGTranscoding !== true) {
            return res.status(503).send('This generated channel requires transcoded video.');
        }
        return generatedChannels.serve(channel, res, ffmpegSettings);
    }

    async function mayReachHardBreaks(channel) {
        const pending = new Map([[channel.number, channel]]);
        const visited = new Set([channel.number]);
        let remainingPrograms = 100000;
        try {
            for (const [number, saved] of pending) {
                const current = saved || await channelService.getChannel(number);
                if (!current) continue;
                if (current._hardBreaks) return true;
                for (const program of current.programs) {
                    if (--remainingPrograms < 0) return true;
                    if (!program.isOffline || program.type !== 'redirect') continue;
                    const target = Number(program.channel);
                    if (!Number.isInteger(target) || visited.has(target)) continue;
                    if (visited.size >= 64) return true;
                    visited.add(target);
                    pending.set(target, null);
                }
            }
        } catch {
            return true;
        }
        return false;
    }

    router.get('/setup', (req, res) => {
        let ffmpegSettings = db['ffmpeg-settings'].find()[0]
        // Check if ffmpeg path is valid
        if (!fs.existsSync(ffmpegSettings.ffmpegPath)) {
            res.status(500).send("FFMPEG path is invalid. The file (executable) doesn't exist.")
            console.error("The FFMPEG Path is invalid. Please check your configuration.")
            return
        }

        console.log(`\r\nStream starting. Channel: 1 (dizqueTV)`)

        let ffmpeg = new FFMPEG_TEXT(ffmpegSettings, 'dizqueTV (No Channels Configured)', 'Configure your channels using the dizqueTV Web UI')

        ffmpeg.on('data', (data) => { res.write(data) })

        ffmpeg.on('error', (err) => {
            console.error("FFMPEG ERROR", err)
            res.status(500).send("FFMPEG ERROR")
            return
        })
        ffmpeg.on('close', () => {
            res.end()
        })

        res.on('close', () => { // on HTTP close, kill ffmpeg
            ffmpeg.kill()
            console.log(`\r\nStream ended. Channel: 1 (dizqueTV)`)
        })
    })
    // Continuously stream video to client. Leverage ffmpeg concat for piecing together videos
    let concat = async (req, res, audioOnly, step) => {
        if ( typeof(step) === 'undefined') {
            step = 0;
        }
        if (stopPlayback) {
            res.status(503).send("Server is shutting down.")
            return;
        }

        // Check if channel queried is valid
        if (typeof req.query.channel === 'undefined') {
            res.status(500).send("No Channel Specified")
            return
        }
        let number = parseInt(req.query.channel, 10);
        let channel =  await channelService.getChannel(number);
        if (channel == null) {
            res.status(500).send("Channel doesn't exist")
            return
        }

        let ffmpegSettings = db['ffmpeg-settings'].find()[0]

        if (channel._generatedChannel) {
            if (step > 0) return res.end();
            return serveGenerated(channel, res, audioOnly, ffmpegSettings);
        }

        // Check if ffmpeg path is valid
        if (!fs.existsSync(ffmpegSettings.ffmpegPath)) {
            res.status(500).send("FFMPEG path is invalid. The file (executable) doesn't exist.")
            console.error("The FFMPEG Path is invalid. Please check your configuration.")
            return
        }

        if (step == 0) {
            res.writeHead(200, {
                'Content-Type': 'video/mp2t'
            })
        }

        console.log(`\r\nStream starting. Channel: ${channel.number} (${channel.name})`)

        let ffmpeg = new FFMPEG(ffmpegSettings, channel);  // Set the transcoder options
        ffmpeg.setAudioOnly(audioOnly);
        let stopped = false;

        function stop() {
            if (! stopped) {
                stopped = true;
                try {
                    res.end();
                } catch (err) {}
                ffmpeg.kill();
            }
        }



        ffmpeg.on('error', (err) => {
            console.error("FFMPEG ERROR", err);
            //status was already sent
            stop();
            return;
        })

        //ffmpeg.on('close', stop)
        
        res.on('close', () => { // on HTTP close, kill ffmpeg
            console.log(`\r\nStream ended. Channel: ${channel.number} (${channel.name})`);
            stop();
        })

        ffmpeg.on('end', () => {
            console.log("Queue exhausted so we are appending the channel stream again to the http output.")
            concat(req, res, audioOnly, step+1);
        })

        let channelNum = parseInt(req.query.channel, 10)
        // Plex DVR appends ?transcode= to the lineup URL, even when it already has a query.
        const tuner = !audioOnly && (typeof req.query.transcode === 'string' || /^\d+\?transcode=/.test(req.query.channel));
        let ff = await ffmpeg.spawnConcat(`http://localhost:${process.env.PORT}/playlist?channel=${channelNum}&audioOnly=${audioOnly}&stepNumber=${step}${tuner ? '&tuner=1' : ''}`);
        ff.pipe(res,  { end: false}  );
    };
    router.get('/video', async(req, res) => {
        return await concat(req, res, false);
    } );
    router.get('/radio', async(req, res) => {
        return await concat(req, res, true);
    } );

    // Stream individual video to ffmpeg concat above. This is used by the server, NOT the client
    let streamFunction = async (req, res, t0, allowSkip) => {
        if (stopPlayback) {
            res.status(503).send("Server is shutting down.")
            return;
        }

        // Check if channel queried is valid
        res.on("error", (e) => {
            console.error("There was an unexpected error in stream.", e);
        } );
        if (typeof req.query.channel === 'undefined') {
            res.status(400).send("No Channel Specified")
            return
        }

        let audioOnly = ("true" == req.query.audioOnly);
        console.log(`/stream audioOnly=${audioOnly}`);
        let session = parseInt(req.query.session);
        let m3u8 = (req.query.m3u8 === '1');
        let number = parseInt(req.query.channel);
        let channel = await channelService.getChannel( number);

        if (channel == null) {
            res.status(404).send("Channel doesn't exist")
            return
        }
        let isLoading = false;
        if ( (typeof req.query.first !== 'undefined') && (req.query.first=='0') ) {
            isLoading = true;
        }

        let isFirst = false;
        if ( (typeof req.query.first !== 'undefined') && (req.query.first=='1') ) {
            isFirst = true;
        }

        let isBetween = ( (typeof req.query.between !== 'undefined') && (req.query.between=='1') );

        let ffmpegSettings = db['ffmpeg-settings'].find()[0]

        if (channel._generatedChannel) {
            if (m3u8 || Number.isFinite(session)) {
                return res.status(409).send('Tune to the generated channel directly.');
            }
            return serveGenerated(channel, res, audioOnly, ffmpegSettings);
        }

        // Check if ffmpeg path is valid
        if (!fs.existsSync(ffmpegSettings.ffmpegPath)) {
            res.status(500).send("FFMPEG path is invalid. The file (executable) doesn't exist.")
            console.error("The FFMPEG Path is invalid. Please check your configuration.")
            return
        }

        if (ffmpegSettings.disablePreludes === true) {
            //disable the preludes
            isBetween = false;
        }

        const continuity = isLocal(req) ? exactSessions.get(session) : null;
        const useContinuity = continuity?.number === number && !m3u8 && !isLoading && !isBetween;
        if (useContinuity) {
            const boundary = continuity.next;
            continuity.next = undefined;
            if (boundary !== undefined && Math.abs(t0 - boundary) <= MAX_BOUNDARY_DELAY &&
                channel._hardBreaks?.clock?.at <= boundary) {
                // FFmpeg can finish a bounded input early or late. Preserve adjacent
                // media offsets without advancing the shared clock ahead of wall time.
                if (boundary > t0) await new Promise(resolve => setTimeout(resolve, boundary - t0));
                if (res.destroyed) return;
                const latest = await channelService.getChannel(number);
                if (res.destroyed) return;
                if (!latest) return res.status(404).send("Channel doesn't exist");
                const now = Date.now();
                t0 = latest._hardBreaks?.clock?.at <= boundary &&
                    latest._revision === channel._revision && boundary <= now ? boundary : now;
                channel = latest;
            }
        }

        const scheduledBreaks = !isLoading && !isBetween && hardBreakSchedule && channel._hardBreaks;
        if (!scheduledBreaks && !isLoading && !isBetween && programmingService.prepareChannel) {
            channel = await programmingService.prepareChannel(t0, channel);
            if (!channel) { res.status(404).send("Channel doesn't exist"); return; }
        }



        // Get video lineup (array of video urls with calculated start times and durations.)

      let prog = null;
      let lineupItem = null;
      let brandChannel = channel;
      let redirectChannels = [];
      let upperBounds = [];
      let exactRedirectChain = false;
      let breakViewersClosed = false;
      const breakViewers = new Set();
      const releaseBreakViewers = () => {
          if (breakViewersClosed) return;
          breakViewersClosed = true;
          res.removeListener('close', releaseBreakViewers);
          for (const number of breakViewers) activeChannelService.registerChannelStopped(Date.now(), number);
      };
      const readCached = async candidate => {
          const cached = channelCache.getCurrentLineupItem(candidate.number, t0, {
              exactBoundaries: Boolean(candidate._sourceAutomation?.enabled),
          });
          if (cached && hardBreakSchedule && cached.redirectChannels?.length > 1) {
              if (cached.redirectChannels.length > MAX_REDIRECT_DEPTH) return null;
              try {
                  for (const { number } of cached.redirectChannels) {
                      if (number === candidate.number) continue;
                      const target = await channelService.getChannel(number);
                      if (!target || target._hardBreaks) return null;
                  }
              } catch {
                  return null;
              }
          }
          return cached;
      };

      const GAP_DURATION = constants.GAP_DURATION;
      if (isLoading) {
          lineupItem = {
             type: 'loading',
             title: "Loading Screen",
             noRealTime: true,
             streamDuration: GAP_DURATION,
             duration: GAP_DURATION,
             redirectChannels: [channel],
             start: 0,
          };
      } else if (isBetween) {
        lineupItem = {
            type: 'interlude',
            title: "Interlude Screen",
            noRealTime: true,
            streamDuration: GAP_DURATION,
            duration: GAP_DURATION,
            redirectChannels: [channel],
            start: 0,
        };
      } else if (!scheduledBreaks) {
        lineupItem = await readCached(channel);
      }
      if (lineupItem != null) {
          redirectChannels = lineupItem.redirectChannels;
          upperBounds = lineupItem.upperBounds;
          brandChannel = redirectChannels[ redirectChannels.length -1];
      } else if (lineupItem == null) {
        const visited = new Set();
        while (true) {
            visited.add(brandChannel.number);
            let bound;
            if (hardBreakSchedule && brandChannel._hardBreaks) {
                exactRedirectChain = true;
                const plexSettings = db['plex-settings']?.find()[0];
                if (!canReadHardBreaks(brandChannel) || ffmpegSettings.enableFFMPEGTranscoding !== true ||
                    plexSettings?.forceDirectPlay) {
                    if (breakViewers.size) releaseBreakViewers();
                    res.status(503).send('Scheduled break playback is unavailable for this channel configuration.');
                    return;
                }
                if (res.destroyed || breakViewersClosed) return;
                if (brandChannel.onDemand?.isOnDemand) {
                    if (!breakViewers.size) res.once('close', releaseBreakViewers);
                    breakViewers.add(brandChannel.number);
                    activeChannelService.registerChannelActive(t0, brandChannel.number);
                }
                try {
                    const recovery = channelService.recovery;
                    const identity = { ...recovery.identity(brandChannel), instance: recovery.instance };
                    const fillers = await fillerDB.getFillersFromChannel(brandChannel);
                    const { selection, channel: saved } = await hardBreakSchedule.checkpoint(brandChannel.number, identity, t0,
                        { running: true, fillers, forPlayback: true, shouldPlay: () => !breakViewersClosed && !res.destroyed });
                    if (breakViewersClosed || res.destroyed) return;
                    if (!selection) throw new Error('No scheduled break position.');
                    const { span, lineup } = selection;
                    if (span.kind === 'hold' && saved._hardBreaks.generation && programmingService.prepareChannel) {
                        await programmingService.prepareChannel(t0, saved);
                        if (breakViewersClosed || res.destroyed) return;
                    }
                    if (brandChannel.number === channel.number) channel = saved;
                    brandChannel = saved;
                    bound = span.duration;
                    lineupItem = lineup;
                    const program = span.index === undefined ? null : saved.programs[span.index];
                    prog = { program: program?.type === 'redirect' && program.isOffline ? program :
                        { isOffline: true, duration: bound }, timeElapsed: 0 };
                } catch {
                    if (breakViewersClosed || res.destroyed) return;
                    if (breakViewers.size) releaseBreakViewers();
                    res.status(503).send('The scheduled break position is temporarily unavailable.');
                    return;
                }
            } else {
                prog = programmingService.getCurrentProgramAndTimeElapsed(t0, brandChannel,
                    { exactBoundaries: exactRedirectChain || Boolean(hardBreakSchedule) });
                if (hardBreakSchedule && !exactRedirectChain && !brandChannel._sourceAutomation?.enabled &&
                    prog.program.duration > 2 * constants.SLACK &&
                    prog.timeElapsed > prog.program.duration - constants.SLACK) {
                    const next = brandChannel.programs[(prog.programIndex + 1) % brandChannel.programs.length];
                    if ([prog.program, next].some(item => item?.isOffline && item.type === 'redirect') &&
                        await mayReachHardBreaks(brandChannel)) {
                        exactRedirectChain = true;
                    } else {
                        prog = programmingService.getCurrentProgramAndTimeElapsed(t0, brandChannel);
                    }
                }
                bound = prog.program.duration - prog.timeElapsed;
            }
            activeChannelService.peekChannel(t0, brandChannel.number);
            redirectChannels.push(helperFuncs.generateChannelContext(brandChannel));
            upperBounds.push(bound);

            if (lineupItem || !(prog.program.isOffline) || prog.program.type !== 'redirect') {
                break;
            }
            const newChannelNumber = Number(prog.program.channel);
            if (visited.has(newChannelNumber) || (hardBreakSchedule && visited.size >= MAX_REDIRECT_DEPTH)) {
                prog = { program: { isOffline: true, err: Error('Recursive or excessive channel redirect'),
                    duration: Math.min(bound, 60000) }, timeElapsed: 0 };
                break;
            }
            let newChannel;
            try {
                newChannel = await channelService.getChannel(newChannelNumber);
                if (newChannel && !(hardBreakSchedule && newChannel._hardBreaks) && programmingService.prepareChannel) {
                    newChannel = await programmingService.prepareChannel(t0, newChannel);
                }
            } catch (error) {
                if (!exactRedirectChain) throw error;
                if (breakViewers.size) releaseBreakViewers();
                if (!res.destroyed) res.status(503).send('The scheduled redirect target is temporarily unavailable.');
                return;
            }
            if (newChannel == null) {
                let err = Error("Invalid redirect to a channel that doesn't exist");
                console.error("Invalid redirect to channel that doesn't exist.", err);
                prog = {
                    program: {
                        isOffline: true,
                        err: err,
                        duration : Math.min(bound, 60000),
                    },
                    timeElapsed: 0,
                }
                break;
            }
            if (newChannel._generatedChannel) {
                prog = {
                    program: { isOffline: true, duration: bound, err: Error('Tune to the generated channel directly.') },
                    timeElapsed: 0,
                };
                break;
            }
            brandChannel = newChannel;
            if (!exactRedirectChain && !(hardBreakSchedule && newChannel._hardBreaks)) {
                lineupItem = await readCached(newChannel);
                if (lineupItem) break;
            }
        }
      }
      if (lineupItem == null) {
        if (prog == null) {
            res.status(500).send("server error");
            throw Error("Shouldn't prog be non-null?");
        }
        if (!exactRedirectChain && prog.program.isOffline && !prog.program.err && channel.programs.length == 1 && prog.programIndex != -1) {
            //there's only one program and it's offline. So really, the channel is
            //permanently offline, it doesn't matter what duration was set
            //and it's best to give it a long duration to ensure there's always
            //filler to play (if any)
            let t = 365*24*60*60*1000;
            prog.program = {
                duration: t,
                isOffline : true,
            };
        } else if ( allowSkip && !exactRedirectChain && !prog.program.err && !(channel._sourceAutomation && channel._sourceAutomation.enabled) &&
            (prog.program.isOffline && prog.program.duration - prog.timeElapsed <= constants.SLACK + 1) ) {
            //it's pointless to show the offline screen for such a short time, might as well
            //skip to the next program
            let dt = prog.program.duration - prog.timeElapsed;
            for (let i = 0; i < redirectChannels.length; i++) {
                channelCache.clearPlayback(redirectChannels[i].number );
            }
            console.log("Too litlle time before the filler ends, skip to next slot");
            return await streamFunction(req, res, t0 + dt + 1, false);
        }
        if ( (prog == null) || (typeof(prog) === 'undefined') || (prog.program == null) || (typeof(prog.program) == "undefined") ) {
            throw "No video to play, this means there's a serious unexpected bug or the channel db is corrupted."
        }
        try {
            const fillers = await fillerDB.getFillersFromChannel(brandChannel);
            if (breakViewersClosed || res.destroyed) return;
            const decision = prog.program.isOffline && channelService.recordFillerDecision ? {} : undefined;
            if (exactRedirectChain) prog = { ...prog, exactBounds: true, streamDuration: Math.min(...upperBounds) };
            let lineup = helperFuncs.createLineup(programPlayTimeDB, prog, brandChannel, fillers,
                exactRedirectChain ? false : isFirst, decision);
            lineupItem = lineup.shift();
            if (exactRedirectChain) {
                lineupItem.exactBounds = true;
                lineupItem.beginningOffset = 0;
            }
            if (decision?.outcome) channelService.recordFillerDecision(brandChannel, decision);
        } catch (err) {
            console.log("Error when attempting to pick video: " +err.stack);
            lineupItem = exactRedirectChain ? {
                type: 'offline', err, duration: Math.min(...upperBounds), start: 0,
                streamDuration: Math.min(...upperBounds), exactBounds: true,
            } : {
                isOffline: true,
                err: err,
                duration : 60000,
            };
        }
      }

        if ( !isBetween && !isLoading && (lineupItem != null) ) {
            let upperBound = exactRedirectChain ? Math.min(...upperBounds) : 1000000000;
            let beginningOffset = 0;
            if (typeof(lineupItem.beginningOffset) !== 'undefined') {
                beginningOffset = lineupItem.beginningOffset;
            }
            //adjust upper bounds and record playbacks
            for (let i = redirectChannels.length-1; i >= 0; i--) {
                lineupItem = JSON.parse( JSON.stringify(lineupItem ));
                lineupItem.redirectChannels = redirectChannels;
                lineupItem.upperBounds = upperBounds;
                let u = upperBounds[i] + beginningOffset;
                if (typeof(u) !== 'undefined') {
                    let u2 = upperBound;
                    if ( typeof(lineupItem.streamDuration) !== 'undefined') {
                        u2 = Math.min(u2, lineupItem.streamDuration);
                    }
                    lineupItem.streamDuration = Math.min(u2, u);
                    upperBound = lineupItem.streamDuration;
                }
                channelCache.recordPlayback(programPlayTimeDB, redirectChannels[i].number, t0, lineupItem,
                    { cacheLineup: !exactRedirectChain, preserveCooldown: exactRedirectChain });
            }
        }
 
        let t2 = (new Date()).getTime();
        console.log( `Decision Latency: (${t2-t0})ms` );


        console.log("=========================================================");
        console.log("! Start playback");
        console.log(`! Channel: ${channel.name} (${channel.number})`);
        if (typeof(lineupItem.title) === 'undefined') {
            lineupItem.title = 'Unknown';
        }
        console.log(`! Title: ${lineupItem.title}`);
        if ( typeof(lineupItem.streamDuration) === 'undefined') {
            console.log(`! From : ${lineupItem.start}`);
        } else {
            console.log(`! From : ${lineupItem.start} to: ${lineupItem.start + lineupItem.streamDuration}`);
        }
        console.log("=========================================================");

        if (!isLoading && !isBetween && !exactRedirectChain) {
            channelCache.recordPlayback(programPlayTimeDB, channel.number, t0, lineupItem);
        }
        if (wereThereTooManyAttempts(session, lineupItem)) {
            console.error("There are too many attempts to play the same item in a short period of time, playing the error stream instead.");
            lineupItem = lineupItem.exactBounds ? {
                type: 'offline', err: Error("Too many attempts, throttling.."), start: 0,
                streamDuration: lineupItem.streamDuration, exactBounds: true,
            } : {
                isOffline: true,
                err: Error("Too many attempts, throttling.."),
                duration : 60000,
            };
        }
        
        let combinedChannel = helperFuncs.generateChannelContext(brandChannel);
        combinedChannel.transcoding = channel.transcoding;

        let playerContext = {
            lineupItem : lineupItem,
            ffmpegSettings : { ...ffmpegSettings, tunerStart: isFirst && req.query.tuner === '1' && isLocal(req) },
            channel: combinedChannel,
            db: db,
            m3u8: m3u8,
            audioOnly : audioOnly,
        }
        
        let player = new ProgramPlayer(playerContext);
        let stopped = false;
        let stop = () => {
            if (!stopped) {
                stopped = true;
                if (breakViewers.size) releaseBreakViewers();
                player.cleanUp();
                player = null;
                res.end();
            }
        };
        var playerObj = null;
        res.writeHead(200, {
            'Content-Type': 'video/mp2t'
        });

        const stopDuringStartup = () => stop();
        const legacyViewers = redirectChannels.filter(context => !breakViewers.has(context.number));
        if (legacyViewers.length) shieldActiveChannels(legacyViewers, t0, constants.START_CHANNEL_GRACE_PERIOD);
        res.once('close', stopDuringStartup);
        if (res.destroyed) return stop();

        let t1;

        try {
            playerObj = await player.play(res);
            if (stopped) return;
            t1 = (new Date()).getTime();
            console.log( `Player Latency: (${t1-t0})ms` );
        } catch (err) {
            if (stopped) return;
            console.log("Error when attempting to play video: " +err.stack);
            try {
                res.status(500).send("Unable to start playing video.").end();
            } catch (err2) {
                console.log(err2.stack);
            }
            stop();
            return;
        } finally {
            res.removeListener('close', stopDuringStartup);
        }

        if (! isLoading) {
            //setup end event to mark the channel as not playing anymore
            let t0 = new Date().getTime();
            let b = 0;
            let stopDetected = false;
            if (typeof(lineupItem.beginningOffset) !== 'undefined') {
                b = lineupItem.beginningOffset;
                t0 -= b;
            }

            // we have to do it for every single redirected channel...

            for (let i = legacyViewers.length-1; i >= 0; i--) {
                activeChannelService.registerChannelActive(t0, legacyViewers[i].number);
            }
            let listener = (data) => {
                if (data.ignoreOnDemand) {
                    console.log("Ignore channel update because it is from on-demand service");
                    return;
                }
                let shouldStop = false;
                try {
                    for (let i = 0; i < redirectChannels.length; i++) {
                        if (redirectChannels[i].number == data.channelNumber) {
                            shouldStop = true;
                        }
                    }
                    if (shouldStop) {
                        console.log("Playing channel has received an update.");
                        if (legacyViewers.length) shieldActiveChannels(legacyViewers, t0, constants.CHANNEL_STOP_SHIELD);
                        setTimeout(stop, 100);
                    }
                } catch (error) {
                    console.err("Unexpected error when processing channel change during playback", error);
                }
                        
            };
            channelService.on("channel-update", listener);

            let oldStop = stop;
            stop = () => {
                channelService.removeListener("channel-update", listener);
                if (!stopDetected) {
                    stopDetected = true;
                    let t1 = new Date().getTime();
                    t1 =  Math.max( t0 + 1, t1  - constants.FORGETFULNESS_BUFFER - b );
                    for (let i = legacyViewers.length-1; i >= 0; i--) {
                        activeChannelService.registerChannelStopped(t1, legacyViewers[i].number);
                    }
                }
                oldStop();
            };
        }
        let stream = playerObj;



        //res.write(playerObj.data);


        stream.on("end", async (outcome) => {
            let t2 = (new Date()).getTime();
            console.log("Played video for: " + (t2 - t1) + " ms");
            try {
                if (!stopped && programmingService.finishPlayback && playerContext.lineupItem._sourceRef) {
                    await programmingService.finishPlayback(brandChannel.number, lineupItem, outcome);
                }
            } catch (error) {
                console.error("Source playback completion could not be saved.");
            }
            if (!stopped && useContinuity && lineupItem.exactBounds && outcome?.successful !== false &&
                Number.isFinite(lineupItem.streamDuration)) {
                continuity.next = t0 + lineupItem.streamDuration;
            }
            stop();
        });
        if (lineupItem.exactBounds) {
            stream.once('error', stop);
            stream.once('close', stop);
        }
        res.on("close", () => {
            let t2 = (new Date()).getTime();
            console.log("Played video for: " + (t2 - t1) + " ms");
            console.log("Client Closed");
            stop();
        });
    };

    router.get('/stream', async (req, res) => {
        let t0 = (new Date).getTime();
        return await streamFunction(req, res, t0, true);
    });


    router.get('/m3u8',  async (req, res) => {
        if (stopPlayback) {
            res.status(503).send("Server is shutting down.")
            return;
        }


        let sessionId = StreamCount++;

        //res.type('application/vnd.apple.mpegurl')
        res.type("application/x-mpegURL");

        // Check if channel queried is valid
        if (typeof req.query.channel === 'undefined') {
            res.status(500).send("No Channel Specified")
            return
        }

        let channelNum = parseInt(req.query.channel, 10)
        let channel =  await channelService.getChannel(channelNum );
        if (channel == null) {
            res.status(500).send("Channel doesn't exist")
            return
        }
        if (channel._generatedChannel) return res.status(409).send('Tune to the generated channel directly.');

        // Maximum number of streams to concatinate beyond channel starting
        // If someone passes this number then they probably watch too much television
        let maxStreamsToPlayInARow = 100;

        var data = "#EXTM3U\n"

        data += `#EXT-X-VERSION:3
        #EXT-X-MEDIA-SEQUENCE:0
        #EXT-X-ALLOW-CACHE:YES
        #EXT-X-TARGETDURATION:60
        #EXT-X-PLAYLIST-TYPE:VOD\n`;

        let ffmpegSettings = db['ffmpeg-settings'].find()[0]

        cur ="59.0";

        if ( ffmpegSettings.enableFFMPEGTranscoding === true) {
            //data += `#EXTINF:${cur},\n`;
            data += `${req.protocol}://${req.get('host')}/stream?channel=${channelNum}&first=0&m3u8=1&session=${sessionId}\n`;
        }
        //data += `#EXTINF:${cur},\n`;
        data += `${req.protocol}://${req.get('host')}/stream?channel=${channelNum}&first=1&m3u8=1&session=${sessionId}\n`
        for (var i = 0; i < maxStreamsToPlayInARow - 1; i++) {
            //data += `#EXTINF:${cur},\n`;
            data += `${req.protocol}://${req.get('host')}/stream?channel=${channelNum}&m3u8=1&session=${sessionId}\n`
        }

        res.send(data)
    })
    router.get('/playlist', async (req, res) => {
        if (stopPlayback) {
            res.status(503).send("Server is shutting down.")
            return;
        }


        res.type('text')

        // Check if channel queried is valid
        if (typeof req.query.channel === 'undefined') {
            res.status(500).send("No Channel Specified")
            return
        }

        let stepNumber = parseInt(req.query.stepNumber, 10)
        if (isNaN(stepNumber)) {
            stepNumber = 0;
        }
        let channelNum = parseInt(req.query.channel, 10)
        let channel = await channelService.getChannel(channelNum );
        if (channel == null) {
            res.status(500).send("Channel doesn't exist")
            return
        }
        if (channel._generatedChannel) return res.status(409).send('Tune to the generated channel directly.');

        // Maximum number of streams to concatinate beyond channel starting
        // If someone passes this number then they probably watch too much television
        let maxStreamsToPlayInARow = 100;

        // Live HTTP segments cannot seek; FFmpeg 9 otherwise stops at the first segment's EOF.
        var data = "ffconcat version 1.0\n"

        let ffmpegSettings = db['ffmpeg-settings'].find()[0]

        let sessionId = StreamCount++;
        let audioOnly = ("true" == req.query.audioOnly);

        let transcodingEnabled = (ffmpegSettings.enableFFMPEGTranscoding === true)
            && (ffmpegSettings.normalizeVideoCodec === true)
            && (ffmpegSettings.normalizeAudioCodec === true)
            && (ffmpegSettings.normalizeResolution === true)
            && (ffmpegSettings.normalizeAudio === true);
        const hasBreaks = hardBreakSchedule && await mayReachHardBreaks(channel);
        const useInterludes = transcodingEnabled && !audioOnly && !hasBreaks;
        if (channel._hardBreaks && isLocal(req)) {
            exactSessions.set(sessionId, { number: channelNum });
            if (exactSessions.size > MAX_EXACT_SESSIONS) exactSessions.delete(exactSessions.keys().next().value);
        }

        // A separate loading clip resets timestamps before Plex can finish its first DVR segment.
        const tunerStart = useInterludes && req.query.tuner === '1';
        if (useInterludes && stepNumber === 0 && !tunerStart) {
            data += `file 'http://localhost:${process.env.PORT}/stream?channel=${channelNum}&first=0&session=${sessionId}&audioOnly=${audioOnly}'\noption seekable 0\n`;
        }
        let remaining = maxStreamsToPlayInARow;
        if (stepNumber == 0) {
            data += `file 'http://localhost:${process.env.PORT}/stream?channel=${channelNum}&first=1&session=${sessionId}&audioOnly=${audioOnly}${tunerStart ? '&tuner=1' : ''}'\noption seekable 0\n`

            if (useInterludes) {
                data += `file 'http://localhost:${process.env.PORT}/stream?channel=${channelNum}&between=1&session=${sessionId}&audioOnly=${audioOnly}'\noption seekable 0\n`;
            }
            remaining--;
        }

        for (var i = 0; i < remaining; i++) {
            data += `file 'http://localhost:${process.env.PORT}/stream?channel=${channelNum}&session=${sessionId}&audioOnly=${audioOnly}'\noption seekable 0\n`
            if (useInterludes) {
                data += `file 'http://localhost:${process.env.PORT}/stream?channel=${channelNum}&between=1&session=${sessionId}&audioOnly=${audioOnly}'\noption seekable 0\n`
            }
        }

        res.send(data)
    })

    let shieldActiveChannels = (channelList, t0, timeout) => {
        // because of channel redirects, it's possible that multiple channels
        // are being played at once. Mark all of them as being played
        // this is a grave period of 30
        //mark all channels being played as active:
        for (let i = channelList.length-1; i >= 0; i--) {
            activeChannelService.registerChannelActive(t0,  channelList[i].number);
        }
        setTimeout( () => {
            for (let i = channelList.length-1; i >= 0; i--) {
                activeChannelService.registerChannelStopped(t0,  channelList[i].number);
            }
        }, timeout );
    }


    let mediaPlayer = async(channelNum, path, req, res) => {
        let channel = await channelService.getChannel(channelNum );
        if (channel === null) {
            res.status(404).send("Channel not found.");
            return;
        }
        if (path === 'm3u8' && channel._generatedChannel) path = 'video';
        res.type('video/x-mpegurl');
        res.status(200).send(`#EXTM3U\n${req.protocol}://${req.get('host')}/${path}?channel=${channelNum}\n\n`);
    }

    router.get('/media-player/:number.m3u', async (req, res) => {
        try {
            let channelNum = parseInt(req.params.number, 10);
            let path ="video";
            if (req.query.fast==="1") {
                path ="m3u8";
            }
            return await mediaPlayer(channelNum, path, req, res);
        } catch(err) {
            console.error(err);
            res.status(500).send("There was an error.");
        }
    });


    router.get('/media-player/fast/:number.m3u', async (req, res) => {
        try {
            let channelNum = parseInt(req.params.number, 10);
            let path ="m3u8";
            return await mediaPlayer(channelNum, path, req, res);
        } catch(err) {
            console.error(err);
            res.status(500).send("There was an error.");
        }
    });

    router.get('/media-player/radio/:number.m3u', async (req, res) => {
        try {
            let channelNum = parseInt(req.params.number, 10);
            let path ="radio";
            return await mediaPlayer(channelNum, path, req, res);
        } catch(err) {
            console.error(err);
            res.status(500).send("There was an error.");
        }
    });



    return router
}
