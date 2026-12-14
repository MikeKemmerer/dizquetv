
const express = require('express')
const path = require('path')
const fs = require('fs')
const constants = require('./constants');
const JSONStream = require('JSONStream');
const FFMPEGInfo = require('./ffmpeg-info');
const PlexServerDB = require('./dao/plex-server-db');
const FillerDB = require('./dao/filler-db');
const Plex = require("./plex.js");

const timeSlotsService = require('./services/time-slots-service');
const randomSlotsService = require('./services/random-slots-service');
const throttle = require('./services/throttle');
const safeUploadName = require('./services/safe-upload-name');
const parseImageUpload = require('./services/parse-image-upload');
const rateLimit = require('express-rate-limit');
const { UpdateChecker } = require('./services/update-checker');
const { sourceRouter, editorConfiguration } = require('./services/source-api');
const createMediaDiagnostics = require('./services/media-diagnostics');

function safeString(object) {
  let o = object;
  for(let i = 1; i < arguments.length; i++) {
    o = o[arguments[i]];
    if (typeof(o) === 'undefined') {
      return "missing";
    }
  }
  return String(o);
}

const { configureGenerated } = require('./services/generated-channel');

module.exports = { router: api }
function api(db, channelService, fillerDB, customShowDB, xmltvInterval,  guideService, _m3uService, eventService, ffmpegSettingsService, sourceServices = {} ) {
    let m3uService = _m3uService;
    const router = express.Router()
    const updateChecker = new UpdateChecker();
    const plexServerDB = sourceServices.plexServerDB || new PlexServerDB(channelService, fillerDB, customShowDB, db);
    const diagnoseMedia = createMediaDiagnostics({
        channelService, resolveConnection: id => plexServerDB.getSourceConnection(id),
        findByName: name => {
            if (typeof name !== 'string' || name.length > 256) return null;
            const matches = db['plex-servers'].find({ name });
            return matches.length === 1 ? matches[0] : null;
        },
    });
    router.use('/api/channel-sources', sourceRouter({ channelService, ...sourceServices }));
    const uploadRateLimit = rateLimit({
        windowMs: 60 * 1000,
        max: 30,
        message: 'Too many image uploads; please try again later.'
    });
    const diagnosticLimit = rateLimit({ windowMs: 60000, max: 12, message: { error: 'MEDIA_CHECK_LIMIT' } });
    router.post('/api/channel-editor/:number/media-check', diagnosticLimit, async (req, res) => {
        const number = Number(req.params.number), offset = req.body?.offset ?? 0;
        res.set('Cache-Control', 'no-store');
        if (!/^[1-9]\d{0,8}$/.test(req.params.number) || !Number.isSafeInteger(offset) || offset < 0 || offset > 200000) {
            return res.status(400).json({ error: 'MEDIA_CHECK_INVALID' });
        }
        try {
            const result = await diagnoseMedia(number, offset);
            res.status(result.status).json(result.body);
        } catch {
            res.status(503).json({ error: 'MEDIA_CHECK_UNAVAILABLE' });
        }
    });

    router.get('/api/version', async (req, res) => {
      let v = 'Unknown';
      let ffmpegError;
      try {
        let ffmpegSettings = db['ffmpeg-settings'].find()[0];
        v = await (new FFMPEGInfo(ffmpegSettings)).getVersion();
      } catch(err) {
          console.error(err);
          ffmpegError = 'Unable to determine configured FFmpeg version.';
      }
        res.send({
            "dizquetv" : constants.VERSION_NAME,
            "ffmpeg" : v,
            "nodejs" : process.version,
            ...(ffmpegError ? { ffmpegError } : {}),
        });
    });
    router.get('/api/version/updates', async (req, res) => {
      try { res.json(await updateChecker.check(req.query.refresh === '1')); }
      catch (error) { console.error(error); res.status(503).json({ error: 'Update information is unavailable.' }); }
    });
    router.get('/api/instance', async (req, res) => {
      try {
        if (!channelService.recovery) return res.sendStatus(503);
        await channelService.recovery.ready;
        return res.json({
          id: channelService.recovery.instance,
          name: process.env.DIZQUETV_INSTANCE_NAME || 'dizqueTV',
          version: constants.VERSION_NAME,
        });
      } catch (error) { console.error(error); return res.sendStatus(500); }
    });

    // Plex Servers
    router.get('/api/plex-servers', (req, res) => {
      try {
        let servers = db['plex-servers'].find()
        servers.sort( (a,b) => { return a.index - b.index } );
        res.send(servers)
      } catch(err) {
         console.error(err);
        res.status(500).send("error");
      }
    })
    router.post("/api/plex-servers/status", async (req, res) => {
      try {
        let servers = db['plex-servers'].find( {
            name: req.body.name,
        });
        if (servers.length != 1) {
            return res.status(404).send(req.t("api.plex_server_not_found"));
        }
        let plex = new Plex(servers[0]);
        let s = await Promise.race( [
            (async() => {
                return await plex.checkServerStatus();
            })(),
            new Promise( (resolve, reject) => {
                setTimeout( () => { resolve(-1); }, 60000);
            }),
        ]);
        res.send( {
            status: s,
        });
      } catch(err) {
        console.error(err);
       res.status(500).send("error");
      }
    })
    router.post("/api/plex-servers/foreignstatus", async (req, res) => {
      try {
        let server = req.body;
        let plex = new Plex(server);
        let s = await Promise.race( [
            (async() => {
                return await plex.checkServerStatus();
            })(),
            new Promise( (resolve, reject) => {
                setTimeout( () => { resolve(-1); }, 60000);
            }),
        ]);
        res.send( {
            status: s,
        });
      } catch(err) {
        console.error(err);
       res.status(500).send("error");
      }
    })
    router.delete('/api/plex-servers', async (req, res) => {
      let name = "unknown";
      try {
        name = req.body.name;
        if (typeof(name) === 'undefined') {
            return res.status(400).send("Missing name");
        }
        let report = await plexServerDB.deleteServer(name);
        res.send(report)
        eventService.push(
          "settings-update",
          {
            "message": `Plex server ${name} removed.`,
            "module" : "plex-server",
            "detail" : {
              "serverName" : name,
              "action" : "delete"
            },
            "level" : "warn"
          }
        );

      } catch(err) {
        console.error(err);
       res.status(500).send("error");
       eventService.push(
        "settings-update",
        {
          "message": "Error deleting plex server.",
          "module" : "plex-server",
          "detail" : {
            "action": "delete",
            "serverName" : name,
            "error" : safeString(err, "message"),
          },
          "level" : "danger"
        }
      );
      }
    })
    router.post('/api/plex-servers', async (req, res) => {
        try {
            let report = await plexServerDB.updateServer(req.body);
            let modifiedPrograms = 0;
            let destroyedPrograms = 0;
            report.forEach( (r) => {
              modifiedPrograms += r.modifiedPrograms;
              destroyedPrograms += r.destroyedPrograms;
            } );
            res.status(204).send("Plex server updated.");;
            eventService.push(
              "settings-update",
              {
                "message": `Plex server ${req.body.name} updated. ${modifiedPrograms} programs modified, ${destroyedPrograms} programs deleted`,
                "module" : "plex-server",
                "detail" : {
                  "serverName" : req.body.name,
                  "action" : "update"
                },
                "level" : "warning"
              }
            );
        
        } catch (err) {
            console.error("Could not update plex server.", err);
            res.status(400).send("Could not add plex server.");
            eventService.push(
              "settings-update",
              {
                "message": "Error updating plex server.",
                "module" : "plex-server",
                "detail" : {
                  "action": "update",
                  "serverName" : safeString(req, "body", "name"),
                  "error" : safeString(err, "message"),
                },
                "level" : "danger"
              }
            );
        }
    })
    router.put('/api/plex-servers', async (req, res) => {
        try {
            await plexServerDB.addServer(req.body);
            res.status(201).send("Plex server added.");;
            eventService.push(
              "settings-update",
              {
                "message": `Plex server ${req.body.name} added.`,
                "module" : "plex-server",
                "detail" : {
                  "serverName" : req.body.name,
                  "action" : "add"
                },
                "level" : "info"
              }
            );

        } catch (err) {
            console.error("Could not add plex server.", err);
            res.status(400).send("Could not add plex server.");
            eventService.push(
              "settings-update",
              {
                "message": "Error adding plex server.",
                "module" : "plex-server",
                "detail" : {
                  "action": "add",
                  "serverName" : safeString(req, "body", "name"),
                  "error" : safeString(err, "message"),
                },
                "level" : "danger"
              }
            );
        }
    })


    // Channels
    router.get('/api/channels', async (req, res) => {
      try {
        let channels = await channelService.getAllChannelNumbers();
        channels.sort((a, b) => { return a.number < b.number ? -1 : 1 })
        res.send(channels)
      } catch(err) {
        console.error(err);
       res.status(500).send("error");
      }
    })
    function recoveryError(res, error) {
      if (error.code === 'GENERATION_DISABLE_BREAKS_FIRST') {
        return res.status(400).json({ error: 'Turn off scheduled breaks before changing followed-source automation.' });
      }
      if (error.code === 'CHANNEL_GENERATED_ON_DEMAND') return res.status(400).json({ error: error.message });
      if (error.code === 'FILLER_CLIP_REMOVED') return res.status(422).json({ error: error.message });
      if (/^(SOURCE|GENERATION|RECIPE)_/.test(error.code || '')) {
        const status = ['SOURCE_API_DISABLED', 'SOURCE_RUNTIME_STOPPING'].includes(error.code) ? 503 :
          error.code === 'SOURCE_NOT_FOUND' ? 404 :
          /CONFLICT|STALE|ALREADY_FOLLOWED|NOT_READY/.test(error.code) ? 409 :
          /AUTHORIZATION|CONNECTION_CHANGED/.test(error.code) ? 403 :
          /LIMIT/.test(error.code) ? 413 : /INVALID|CALENDAR|REQUIRED/.test(error.code) ? 400 : 500;
        return res.status(status).json({ error: status === 500 ? 'SOURCE_OPERATION_FAILED' : error.code });
      }
      if (error.code === 'CHANNEL_CONFLICT') return res.status(409).json({ error: error.message });
      if (error.code === 'INVALID_CHANNEL_NUMBER') return res.status(400).json({ error: error.message });
      if (error.code === 'ENOENT') return res.status(404).json({ error: 'Channel not found' });
      console.error(error);
      return res.status(500).json({ error: 'Unable to complete channel recovery operation.' });
    }
    router.get('/api/channel-editor/:number/filler-decision', async (req, res) => {
      res.set('Cache-Control', 'no-store');
      try {
        const result = await channelService.getFillerDecision(req.params.number);
        return result ? res.json(result) : res.sendStatus(404);
      } catch (error) { return recoveryError(res, error); }
    });
    router.get('/api/channel-editor/:number', async (req, res) => {
      try {
        if (!channelService.recovery) return res.status(503).json({ error: 'Recovery is unavailable.' });
        if (!/^(0|[1-9][0-9]*)$/.test(req.params.number) || !Number.isSafeInteger(Number(req.params.number))) return res.sendStatus(400);
        const snapshot = await channelService.recovery.snapshot(Number(req.params.number));
        return res.json(snapshot);
      } catch (error) { return recoveryError(res, error); }
    });
    const sourceEditorLimit = rateLimit({ windowMs: 60000, max: 30, standardHeaders: true, legacyHeaders: false,
      message: { error: 'SOURCE_RATE_LIMITED' } });
    const weatherLookupLimit = rateLimit({ windowMs: 60000, max: 12, standardHeaders: true, legacyHeaders: false,
      message: { error: 'Too many location searches. Try again in a minute.' } });
    router.post('/api/generated-channels/weather/locations', (_req, res, next) => {
      res.set('Cache-Control', 'no-store');
      next();
    }, weatherLookupLimit, async (req, res) => {
      if (!sourceServices.weatherLocations) return res.status(503).json({ error: 'Location lookup is unavailable. You can enter coordinates manually.' });
      try {
        return res.json(await sourceServices.weatherLocations(req.body?.query));
      } catch (error) {
        if (error.code === 'WEATHER_LOOKUP_INPUT') return res.status(400).json({ error: error.message });
        if (error.code === 'WEATHER_LOOKUP_BUSY') {
          return res.status(429).set('Retry-After', '5').json({ error: 'Location lookup is busy. Try again shortly.' });
        }
        return res.status(502).json({ error: 'Location lookup is unavailable. Try again or enter coordinates manually.' });
      }
    });
    router.get('/api/generated-channels/music', sourceEditorLimit, async (req, res) => {
      res.set('Cache-Control', 'no-store');
      const music = sourceServices.generatedChannels?.music;
      if (!music) return res.sendStatus(503);
      try {
        if (req.query.server !== undefined) return res.json(req.query.homeProfile === undefined
          ? await music.profiles(req.query.server) : await music.playlists(req.query.server, req.query.homeProfile));
        return res.json(req.query.profile === undefined ? music.connections() : await music.playlists(req.query.profile));
      } catch {
        return res.status(502).json({ error: 'Plex Home profiles or audio playlists are unavailable for this selection.' });
      }
    });
    router.put('/api/channel-editor/:number/generated', sourceEditorLimit, async (req, res) => {
      res.set('Cache-Control', 'no-store');
      const { expected, definition } = req.body || {};
      if (!sourceServices.generatedChannels) return res.sendStatus(503);
      if (!expected || ![expected.id, expected.revision, expected.instance].every(value => typeof value === 'string') ||
          definition === undefined) return res.sendStatus(400);
      try {
        if (definition && db['ffmpeg-settings'].find()[0].enableFFMPEGTranscoding !== true) {
          throw new RangeError('Generated channels require FFmpeg transcoding.');
        }
        const state = await configureGenerated(definition, sourceServices.generatedChannels.music,
          zip => Boolean(sourceServices.generatedChannels.weatherstar?.(req.params.number, zip)));
        const saved = await channelService.setGeneratedChannel(req.params.number, expected, state);
        return res.json({ revision: saved._revision, definition: saved._generatedChannel ?? null });
      } catch (error) {
        if (error instanceof RangeError) return res.status(400).json({ error: error.message });
        if (error.code?.startsWith('FILLER_PLEX_')) return res.status(502).json({ error: 'The linked Plex playlist is unavailable.' });
        return recoveryError(res, error);
      }
    });
    router.put('/api/channel-editor/:number/hard-breaks', sourceEditorLimit, async (req, res) => {
      res.set('Cache-Control', 'no-store');
      const { expected, rules } = req.body || {};
      if (!sourceServices.hardBreakSchedule) return res.sendStatus(503);
      if (!expected || ![expected.id, expected.revision, expected.instance].every(value => typeof value === 'string') ||
          rules === undefined) return res.sendStatus(400);
      try {
        const ffmpeg = db['ffmpeg-settings'].find()[0];
        const plex = db['plex-settings'].find()[0];
        const channel = await sourceServices.hardBreakSchedule.configureSaved(req.params.number, expected, rules, {
          ffmpegEnabled: ffmpeg.enableFFMPEGTranscoding, forceDirectPlay: plex?.forceDirectPlay,
        });
        return res.json({ revision: channel._revision, rules: channel._hardBreaks?.rules ?? null });
      } catch (error) {
        if (error instanceof RangeError) return res.status(400).json({ error: error.message });
        return recoveryError(res, error);
      }
    });
    router.put('/api/channel-editor', (req, res, next) => req.body?.sourceEdits === undefined && req.body?.generatedDefinition === undefined
      ? next() : sourceEditorLimit(req, res, next), async (req, res) => {
      const { channel, expected, sourceEdits, generatedDefinition } = req.body || {};
      if (!channelService.recovery) return res.sendStatus(503);
      if (!channel || !expected || typeof expected.instance !== 'string' ||
          !Object.prototype.hasOwnProperty.call(expected, 'revision') ||
          !Object.prototype.hasOwnProperty.call(expected, 'id')) return res.sendStatus(400);
      let generatedState;
      if (generatedDefinition !== undefined) {
        res.set('Cache-Control', 'no-store');
        if (!sourceServices.generatedChannels) return res.sendStatus(503);
        if (!generatedDefinition || expected.id !== null || expected.revision !== null || expected.recoveryId ||
            channel._originalChannelNumber !== undefined || sourceEdits !== undefined ||
            !Array.isArray(channel.programs) || !Array.isArray(channel.fallback)) return res.sendStatus(400);
        try {
          if (typeof channel.name !== 'string' || !channel.name.trim()) throw new RangeError('Enter a channel name.');
          if (!/^[1-9]\d{0,8}$/.test(String(channel.number))) {
            throw new RangeError('Choose a channel number from 1 to 999999999 for Browser TV.');
          }
          if (channel.onDemand?.isOnDemand) throw new RangeError('Turn off on-demand mode before creating a generated channel.');
          if (db['ffmpeg-settings'].find()[0].enableFFMPEGTranscoding !== true) {
            throw new RangeError('Generated channels require FFmpeg transcoding.');
          }
          generatedState = await configureGenerated(generatedDefinition, sourceServices.generatedChannels.music,
            zip => Boolean(sourceServices.generatedChannels.weatherstar?.(channel.number, zip)));
        } catch (error) {
          if (error instanceof RangeError) return res.status(400).json({ error: error.message });
          if (error.code?.startsWith('FILLER_PLEX_')) return res.status(502).json({ error: 'The linked Plex playlist is unavailable.' });
          return recoveryError(res, error);
        }
      }
      try {
        const saved = await channelService.saveChannel(channel.number, channel, {
          allowRenumber: true, atomicRenumber: true, expected,
          ...(generatedState ? { generatedState } : {}),
          ...(sourceEdits !== undefined ? {
            sourceConfiguration: editorConfiguration(channelService, sourceServices, sourceEdits, expected),
          } : {}),
        });
        return res.json({ number: saved.number, id: saved._channelId, revision: saved._revision });
      } catch (error) { return recoveryError(res, error); }
    });
    router.delete('/api/channel-editor', async (req, res) => {
      try {
        if (!channelService.recovery) return res.sendStatus(503);
        const { number, expected } = req.body || {};
        if (!expected || typeof expected.instance !== 'string' ||
            !Object.prototype.hasOwnProperty.call(expected, 'revision') ||
            !Object.prototype.hasOwnProperty.call(expected, 'id')) return res.sendStatus(400);
        await channelService.deleteChannel(number, { expected });
        return res.json({ number });
      } catch (error) { return recoveryError(res, error); }
    });
    router.get('/api/channel-recovery', async (req, res) => {
      try { return res.json(channelService.recovery ? await channelService.recovery.deleted() : []); }
      catch (error) { return recoveryError(res, error); }
    });
    router.get('/api/channel-recovery/:id', async (req, res) => {
      try {
        const versions = channelService.recovery && await channelService.recovery.versions(req.params.id);
        return versions ? res.json(versions) : res.sendStatus(404);
      } catch (error) { return recoveryError(res, error); }
    });
    router.delete('/api/channel-recovery/:id', async (req, res) => {
      try {
        const removed = channelService.recovery && await channelService.recovery.removeDeleted(req.params.id);
        return removed ? res.json({ removed: true }) : res.sendStatus(404);
      } catch (error) { return recoveryError(res, error); }
    });
    router.get('/api/channel-recovery/:id/:revision', async (req, res) => {
      try {
        const channel = channelService.recovery && await channelService.recovery.version(req.params.id, req.params.revision);
        return channel ? res.json(channel) : res.sendStatus(404);
      } catch (error) { return recoveryError(res, error); }
    });
    router.delete('/api/channel-recovery/:id/:revision', async (req, res) => {
      try {
        const removed = channelService.recovery && await channelService.recovery.removeVersion(req.params.id, req.params.revision);
        return removed ? res.json({ removed: true }) : res.sendStatus(404);
      } catch (error) { return recoveryError(res, error); }
    });
    router.get('/api/channel/:number', async (req, res) => {
      try {
        let number = parseInt(req.params.number, 10);
        let channel = await channelService.getChannel(number);

        if (channel != null) {
          res.send(channel);
        } else {
            return res.status(404).send("Channel not found");
        }
      } catch(err) {
        console.error(err);
       res.status(500).send("error");
      }
    })
    router.get('/api/channel/programless/:number', async (req, res) => {
      try {
        let number = parseInt(req.params.number, 10);
        let channel = await channelService.getChannel(number);

        if (channel != null) {
          let copy = {};
          Object.keys(channel).forEach( (key) => {
            if (key != 'programs') {
              copy[key] = channel[key];
            }
          } );
          res.send(copy);
        } else {
            return res.status(404).send("Channel not found");
        }
      } catch(err) {
        console.error(err);
       res.status(500).send("error");
      }
    })

    router.get('/api/channel/programs/:number', async (req, res) => {
      try {
        let number = parseInt(req.params.number, 10);
        let channel = await channelService.getChannel(number);

        if (channel != null) {
          let programs = channel.programs;
          if (typeof(programs) === 'undefined') {
            return res.status(404).send("Channel doesn't have programs?");
          }
          res.writeHead(200, {
            'Content-Type': 'application/json'
          });

          let transformStream = JSONStream.stringify();
          transformStream.pipe(res);

          for (let i = 0; i < programs.length; i++) {
            transformStream.write( programs[i] );
            await throttle();
          }
          transformStream.end();

        } else {
          return res.status(404).send("Channel not found");
        }
      } catch(err) {
        console.error(err);
       res.status(500).send("error");
      }
    })
    router.get('/api/channel/description/:number', async (req, res) => {
      try {
        let number = parseInt(req.params.number, 10);
        let channel = await channelService.getChannel(number);
        if (channel != null) {
            res.send({
                number: channel.number,
                icon: channel.icon,
                name: channel.name,
                stealth: channel.stealth,
            });
        } else {
            return res.status(404).send("Channel not found");
        }
      } catch(err) {
        console.error(err);
       res.status(500).send("error");
      }
    })
    router.get('/api/channelNumbers', async (req, res) => {
      try {
        let channels = await channelService.getAllChannelNumbers();
        channels.sort( (a,b) => { return parseInt(a) - parseInt(b) } );
        res.send(channels)
      } catch(err) {
        console.error(err);
       res.status(500).send("error");
      }
    })
    // we urgently need an actual channel service
    router.post('/api/channel', async (req, res) => {
      try {
        await channelService.saveChannel( req.body.number, req.body );
        res.send( { number: req.body.number} )
      } catch(err) {
        if (err && err.code === 'INVALID_CHANNEL_NUMBER') return res.status(400).send('Invalid channel number');
        console.error(err);
        res.status(500).send("error");
      }
    })
    router.put('/api/channel', async (req, res) => {
      try {
        await channelService.saveChannel( req.body.number, req.body, { allowRenumber: true } );
        res.send( { number: req.body.number} )
      } catch(err) {
        if (err && err.code === 'INVALID_CHANNEL_NUMBER') return res.status(400).send('Invalid channel number');
        console.error(err);
        res.status(500).send("error");
      }

    })
    router.delete('/api/channel', async (req, res) => {
      try {
        await channelService.deleteChannel(req.body.number);
        res.send( { number: req.body.number} )
      } catch(err) {
        if (err && err.code === 'INVALID_CHANNEL_NUMBER') return res.status(400).send('Invalid channel number');
        console.error(err);
       res.status(500).send("error");
      }
    })

    router.post('/api/upload/image', uploadRateLimit, parseImageUpload, async (req, res) => {
      try {
        if(!req.files || !req.files.image || Array.isArray(req.files.image)) {
            return res.status(400).send({
                status: false,
                message: 'A single image file is required'
            });
        }

        const logo = req.files.image;
        const name = safeUploadName(logo.name);
        if (name === null) {
            return res.status(400).send({
                status: false,
                message: 'Invalid file name'
            });
        }

        const uploadDirectory = path.resolve(process.env.DATABASE, 'images', 'uploads');
        await logo.mv(path.join(uploadDirectory, name));

        res.send({
            status: true,
            message: 'File is uploaded',
            data: {
                name,
                mimetype: logo.mimetype,
                size: logo.size,
                fileUrl: `${req.protocol}://${req.get('host')}/images/uploads/${encodeURIComponent(name)}`
            }
        });
      } catch (err) {
          res.status(500).send('error');
      } finally {
          if (req.imageUploadCleanup) await req.imageUploadCleanup();
      }
    })

    // Filler
    router.get('/api/fillers', async (req, res) => {
      try {
        let fillers = await fillerDB.getAllFillersInfo();
        res.send(fillers);
      } catch(err) {
        console.error(err);
       res.status(500).send("error");
      }
    })
    router.get('/api/filler/:id', async (req, res) => {
      try {
        let id = req.params.id;
        if (typeof(id) === 'undefined') {
          return res.status(400).send("Missing id");
        }
        let filler = await fillerDB.getFiller(id);
        if (filler == null) {
            return res.status(404).send("Filler not found");
        }
        res.set('X-Filler-Revision', FillerDB.revision(filler));
        res.send(filler);
      } catch(err) {
        console.error(err);
       res.status(500).send("error");
      }
    })
    router.post('/api/filler/:id', async (req, res) => {
      try {
        let id = req.params.id;
        if (typeof(id) === 'undefined') {
          return res.status(400).send("Missing id");
        }
        if (await fillerDB.saveFiller(id, req.body, req.get('X-Filler-Revision')) === false) {
          return res.status(409).json({ error: 'FILLER_LIST_CHANGED' });
        }
        return res.status(204).send({});
      } catch(err) {
        if (err.code === 'FILLER_CLIP_REMOVED') return res.status(409).json({ error: 'FILLER_LIST_CHANGED' });
        console.error(err);
       res.status(500).send("error");
      }
    })
    router.put('/api/filler', async (req, res) => {
      try {
        let uuid = await fillerDB.createFiller(req.body );
        return res.status(201).send({id: uuid});
      } catch(err) {
        if (err.code === 'FILLER_CLIP_REMOVED') return res.status(422).json({ error: err.message });
        console.error(err);
       res.status(500).send("error");
      }
    })
    router.delete('/api/filler/:id', async (req, res) => {
      try {
        let id = req.params.id;
        if (typeof(id) === 'undefined') {
          return res.status(400).send("Missing id");
        }
        await fillerDB.deleteFiller(id);
        return res.status(204).send({});
      } catch(err) {
        console.error(err);
       res.status(500).send("error");
      }
    })

    router.get('/api/filler/:id/channels', async(req, res) => {
      try {
        let id = req.params.id;
        if (typeof(id) === 'undefined') {
          return res.status(400).send("Missing id");
        }
        let channels = await fillerDB.getFillerChannels(id);
        if (channels == null) {
            return res.status(404).send("Filler not found");
        }
        res.send(channels);
      } catch(err) {
        console.error(err);
        res.status(500).send("error");
      }
    } );


    // Custom Shows
    router.get('/api/shows', async (req, res) => {
      try {
        let fillers = await customShowDB.getAllShowsInfo();
        res.send(fillers);
      } catch(err) {
        console.error(err);
       res.status(500).send("error");
      }
    })
    router.get('/api/show/:id', async (req, res) => {
      try {
        let id = req.params.id;
        if (typeof(id) === 'undefined') {
          return res.status(400).send("Missing id");
        }
        let filler = await customShowDB.getShow(id);
        if (filler == null) {
            return res.status(404).send("Custom show not found");
        }
        res.send(filler);
      } catch(err) {
        console.error(err);
       res.status(500).send("error");
      }
    })
    router.post('/api/show/:id', async (req, res) => {
      try {
        let id = req.params.id;
        if (typeof(id) === 'undefined') {
          return res.status(400).send("Missing id");
        }
        await customShowDB.saveShow(id, req.body );
        return res.status(204).send({});
      } catch(err) {
        console.error(err);
       res.status(500).send("error");
      }
    })
    router.put('/api/show', async (req, res) => {
      try {
        let uuid = await customShowDB.createShow(req.body );
        return res.status(201).send({id: uuid});
      } catch(err) {
        console.error(err);
       res.status(500).send("error");
      }
    })
    router.delete('/api/show/:id', async (req, res) => {
      try {
        let id = req.params.id;
        if (typeof(id) === 'undefined') {
          return res.status(400).send("Missing id");
        }
        await customShowDB.deleteShow(id);
        return res.status(204).send({});
      } catch(err) {
        console.error(err);
       res.status(500).send("error");
      }
    });

    // FFMPEG SETTINGS
    router.get('/api/ffmpeg-settings', (req, res) => {
      try {
        let ffmpeg = ffmpegSettingsService.get();
        res.send(ffmpeg)
      } catch(err) {
        console.error(err);
       res.status(500).send("error");
      }
    })
    router.put('/api/ffmpeg-settings', (req, res) => {
      try {
        let result = ffmpegSettingsService.update(req.body);
        let err = result.error

        if (typeof(err) !== 'undefined') {
          return res.status(400).send(err);
        }
        eventService.push(
          "settings-update",
          {
            "message": "FFMPEG configuration updated.",
            "module" : "ffmpeg",
            "detail" : {
              "action" : "update"
            },
            "level" : "info"
          }
        );
        res.send(result.ffmpeg)
      } catch(err) {
        console.error(err);
       res.status(500).send("error");
       eventService.push(
        "settings-update",
        {
          "message": "Error updating FFMPEG configuration.",
          "module" : "ffmpeg",
          "detail" : {
            "action": "update",
            "error" : safeString(err, "message"),
          },
          "level" : "danger"
        }
       );

      }
    })
    router.post('/api/ffmpeg-settings', (req, res) => { // RESET
      try {
        let ffmpeg = ffmpegSettingsService.reset();

        eventService.push(
          "settings-update",
          {
            "message": "FFMPEG configuration reset.",
            "module" : "ffmpeg",
            "detail" : {
              "action" : "reset"
            },
            "level" : "warning"
          }
        );
        res.send(ffmpeg)
      } catch(err) {
        console.error(err);
       res.status(500).send("error");
        eventService.push(
          "settings-update",
          {
            "message": "Error reseting FFMPEG configuration.",
            "module" : "ffmpeg",
            "detail" : {
              "action": "reset",
              "error" : safeString(err, "message"),
            },
            "level" : "danger"
          }
        );

      }

    })

    // PLEX SETTINGS
    router.get('/api/plex-settings', (req, res) => {
      try {
        let plex = db['plex-settings'].find()[0]
        res.send(plex)
      } catch(err) {
        console.error(err);
       res.status(500).send("error");
      }
    })
    router.put('/api/plex-settings', (req, res) => {
      try {
        db['plex-settings'].update({ _id: req.body._id }, req.body)
        let plex = db['plex-settings'].find()[0]
        res.send(plex)
        eventService.push(
          "settings-update",
          {
            "message": "Plex configuration updated.",
            "module" : "plex",
            "detail" : {
              "action" : "update"
            },
            "level" : "info"
          }
        );

      } catch(err) {
        console.error(err);
       res.status(500).send("error");
        eventService.push(
          "settings-update",
          {
            "message": "Error updating Plex configuration",
            "module" : "plex",
            "detail" : {
              "action": "update",
              "error" : safeString(err, "message"),
            },
            "level" : "danger"
          }
        );

      }

    })
    router.post('/api/plex-settings', (req, res) => { // RESET
      try {
        db['plex-settings'].update({ _id: req.body._id }, {
            streamPath: 'plex',
            debugLogging: true,
            directStreamBitrate: '20000',
            transcodeBitrate: '2000',
            mediaBufferSize: 1000,
            transcodeMediaBufferSize: 20000,
            maxPlayableResolution: "1920x1080",
            maxTranscodeResolution: "1920x1080",
            videoCodecs: 'h264,hevc,mpeg2video,av1',
            audioCodecs: 'ac3',
            maxAudioChannels: '2',
            audioBoost: '100',
            enableSubtitles: false,
            subtitleSize: '100',
            updatePlayStatus: false,
            streamProtocol: 'http',
            forceDirectPlay: false,
            pathReplace: '',
            pathReplaceWith: ''
        })
        let plex = db['plex-settings'].find()[0]
        res.send(plex)
        eventService.push(
          "settings-update",
          {
            "message": "Plex configuration reset.",
            "module" : "plex",
            "detail" : {
              "action" : "reset"
            },
            "level" : "warning"
          }
        );
      } catch(err) {
        console.error(err);
       res.status(500).send("error");

        eventService.push(
          "settings-update",
          {
            "message": "Error reseting Plex configuration",
            "module" : "plex",
            "detail" : {
            "action": "reset",
            "error" : safeString(err, "message"),
          },
            "level" : "danger"
          }
        );


      }

    })

    router.get('/api/xmltv-last-refresh', (req, res) => {
      try {
        res.send(JSON.stringify({ value: xmltvInterval.lastUpdated.valueOf() }))
      } catch(err) {
        console.error(err);
       res.status(500).send("error");
      }

    })

    // XMLTV SETTINGS
    router.get('/api/xmltv-settings', (req, res) => {
      try {
        let xmltv = db['xmltv-settings'].find()[0]
        res.send(xmltv)
      } catch(err) {
        console.error(err);
        res.status(500).send("error");
      }

    })
    router.put('/api/xmltv-settings', (req, res) => {
      try {
        let xmltv = db['xmltv-settings'].find()[0]
        db['xmltv-settings'].update(
            { _id: req.body._id },
            {
                _id: req.body._id,
                cache:   req.body.cache,
                refresh: req.body.refresh,
                enableImageCache: (req.body.enableImageCache === true),
                file: xmltv.file,
            }
        );
        xmltv = db['xmltv-settings'].find()[0]
        res.send(xmltv)
        eventService.push(
          "settings-update",
          {
            "message": "xmltv settings updated.",
            "module" : "xmltv",
            "detail" : {
              "action" : "update"
            },
            "level" : "info"
          }
        );
        updateXmltv()
      } catch(err) {
        console.error(err);
        res.status(500).send("error");

        eventService.push(
          "settings-update",
          {
            "message": "Error updating xmltv configuration",
            "module" : "xmltv",
            "detail" : {
            "action": "update",
            "error" : safeString(err, "message"),
          },
            "level" : "danger"
          }
        );

      }

    })
    router.post('/api/xmltv-settings', (req, res) => {
      try {
        db['xmltv-settings'].update({ _id: req.body._id }, {
            _id: req.body._id,
            cache: 12,
            refresh: 4,
            file: process.env.DATABASE + '/xmltv.xml'
        })
        var xmltv = db['xmltv-settings'].find()[0]
        res.send(xmltv)
        eventService.push(
          "settings-update",
          {
            "message": "xmltv settings reset.",
            "module" : "xmltv",
            "detail" : {
              "action" : "reset"
            },
            "level" : "warning"
          }
        );

        updateXmltv()
      } catch(err) {
        console.error(err);
        res.status(500).send("error");
        eventService.push(
          "settings-update",
          {
            "message": "Error reseting xmltv configuration",
            "module" : "xmltv",
            "detail" : {
              "action": "reset",
              "error" : safeString(err, "message"),
            },
            "level" : "danger"
          }
        );

      }
    })

    router.get('/api/guide/status', async (req, res) => {
        try {
            let s = await guideService.getStatus();
            res.send(s);
        } catch(err) {
            console.error(err);
            res.status(500).send("error");
        }
    });

    router.get('/api/guide/now-next', (req, res) => {
        res.set('Cache-Control', 'no-store');
        const { channel } = req.query;
        if (channel === undefined) return res.json(guideService.getNowNext());
        if (typeof channel !== 'string' || !/^[1-9]\d{0,8}$/.test(channel)) {
            return res.status(400).json({ error: 'Choose a channel number from 1 to 999999999.' });
        }
        const info = guideService.getNowNext(Date.now(), channel);
        const refreshHours = Number(db['xmltv-settings'].find()[0]?.refresh);
        const freshnessHours = Number.isFinite(refreshHours) && refreshHours > 0 ? refreshHours : 1;
        const freshUntil = info.updatedAt === null ? null : refreshHours === 0
            ? guideService.cachedUntil ?? null : info.updatedAt + freshnessHours * 3600000 + 300000;
        return res.json({ ...info, freshUntil });
    });

    router.get('/api/guide/debug', async (req, res) => {
      try {
          let s = await guideService.get();
          res.send(s);
      } catch(err) {
          console.error(err);
          res.status(500).send("error");
      }
  });


    router.get('/api/guide/channels/:number', async (req, res) => {
        try {
            let dateFrom = new Date(req.query.dateFrom);
            let dateTo = new Date(req.query.dateTo);
            let lineup = await guideService.getChannelLineup(  req.params.number , dateFrom, dateTo );
            if (lineup == null) {
              console.log(`GET /api/guide/channels/${req.params.number} : 404 Not Found`);
              res.status(404).send("Channel not found in TV guide");
            } else {
              res.send( lineup );
            }
        } catch (err) {
            console.error(err);
            res.status(500).send("error");
        }
    });


    //HDHR SETTINGS
    router.get('/api/hdhr-settings', (req, res) => {
      try {
        let hdhr = db['hdhr-settings'].find()[0]
        res.send(hdhr)
      } catch(err) {
        console.error(err);
        res.status(500).send("error");
      }

    })
    router.put('/api/hdhr-settings', (req, res) => {
      try {
        db['hdhr-settings'].update({ _id: req.body._id }, req.body)
        let hdhr = db['hdhr-settings'].find()[0]
        res.send(hdhr)
        eventService.push(
          "settings-update",
          {
            "message": "HDHR configuration updated.",
            "module" : "hdhr",
            "detail" : {
              "action" : "update"
            },
            "level" : "info"
          }
        );

      } catch(err) {
        console.error(err);
        res.status(500).send("error");
        eventService.push(
          "settings-update",
          {
            "message": "Error updating HDHR configuration",
            "module" : "hdhr",
            "detail" : {
              "action": "action",
              "error" : safeString(err, "message"),
            },
            "level" : "danger"
          }
        );

      }

    })
    router.post('/api/hdhr-settings', (req, res) => {
      try {
        db['hdhr-settings'].update({ _id: req.body._id }, {
            _id: req.body._id,
            tunerCount: 1,
            autoDiscovery: true,
        })
        var hdhr = db['hdhr-settings'].find()[0]
        res.send(hdhr)
        eventService.push(
          "settings-update",
          {
            "message": "HDHR configuration reset.",
            "module" : "hdhr",
            "detail" : {
              "action" : "reset"
            },
            "level" : "warning"
          }
        );

      } catch(err) {
        console.error(err);
        res.status(500).send("error");
        eventService.push(
          "settings-update",
          {
            "message": "Error reseting HDHR configuration",
            "module" : "hdhr",
            "detail" : {
              "action": "reset",
              "error" : safeString(err, "message"),
            },
            "level" : "danger"
          }
        );

      }

    })


    // XMLTV.XML Download
    router.get('/api/xmltv.xml', async (req, res) => {
      try {
        const host = `${req.protocol}://${req.get('host')}`;

        res.set('Cache-Control', 'no-store')
        res.type('application/xml');


        let xmltvSettings = db['xmltv-settings'].find()[0];
        const fileContent = await fs.readFileSync(xmltvSettings.file, 'utf8');
        const fileFinal = fileContent.replace(/\{\{host\}\}/g, host);
        res.send(fileFinal);
      } catch(err) {
        console.error(err);
        res.status(500).send("error");
      }

    })

    //tool services
    router.post('/api/channel-tools/time-slots', async (req, res) => {
      try {
        let toolRes = await timeSlotsService(req.body.programs, req.body.schedule);
        if ( typeof(toolRes.userError) !=='undefined') {
          console.error("time slots error: " + toolRes.userError);
          return res.status(400).send(toolRes.userError);
        }
        await streamToolResult(toolRes, res);
      } catch(err) {
        console.error(err);
        res.status(500).send("Internal error");
      }
    });

    router.post('/api/channel-tools/random-slots', async (req, res) => {
      try {
        let toolRes = await randomSlotsService(req.body.programs, req.body.schedule);
        if ( typeof(toolRes.userError) !=='undefined') {
          console.error("random slots error: " + toolRes.userError);
          return res.status(400).send(toolRes.userError);
        }
        await streamToolResult(toolRes, res);
      } catch(err) {
        console.error(err);
        res.status(500).send("Internal error");
      }
    });

    // CHANNELS.M3U Download 
    router.get('/api/channels.m3u', async (req, res) => {
      try {
        res.type('text');

        const host = `${req.protocol}://${req.get('host')}`;
        const data = await m3uService.getChannelList(host);

        res.send(data);

      } catch(err) {
        console.error(err);
        res.status(500).send("error");
      }

    })


    function updateXmltv() {
        xmltvInterval.updateXML()
        xmltvInterval.restartInterval()
    }
    async function streamToolResult(toolRes, res) {
      let programs = toolRes.programs;
      delete toolRes.programs;
      let s = JSON.stringify(toolRes);
      s = s.slice(0, -1);

      res.writeHead(200, {
        'Content-Type': 'application/json'
      });

      let transformStream = JSONStream.stringify(
        s + ',"programs":[',
        ',' ,
        ']}');
      transformStream.pipe(res);

      for (let i = 0; i < programs.length; i++) {
        transformStream.write( programs[i] );
        await throttle();
      }
      transformStream.end();
    }


    return router
}
