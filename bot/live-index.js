require('dotenv').config();
const admin = require('firebase-admin');
const fs = require('fs');
const path = require('path');
const { doTeamsLogin } = require('./teamsLogin');
const recordLiveClass = require('./live-recorder');
const { uploadToYouTube } = require('./youtube');

if (!process.env.FIREBASE_SERVICE_ACCOUNT_B64 || !process.env.FIREBASE_DB_URL) {
  console.error('Missing Firebase credentials.');
  process.exit(1);
}

const serviceAccount = JSON.parse(
  Buffer.from(process.env.FIREBASE_SERVICE_ACCOUNT_B64, 'base64').toString('utf-8')
);

admin.initializeApp({
  credential: admin.credential.cert(serviceAccount),
  databaseURL: process.env.FIREBASE_DB_URL
});

const db = admin.database();
const OUTPUT_DIR = path.resolve(process.env.RECORDINGS_DIR || './recordings');
const MAX_MS = Number(process.env.MAX_RECORDING_MS || 7200000);
let workerRunning = false;

fs.mkdirSync(OUTPUT_DIR, { recursive: true });
console.log('🤖 Bot is online and listening to Firebase...');

async function acquireUploadLock(db, workerId, timeoutMs = 7200000) {
  const lockRef = db.ref('state/upload_lock');
  console.log(`[UPLOAD LOCK] ${workerId} waiting for YouTube upload slot...`);
  const startTime = Date.now();
  while (Date.now() - startTime < timeoutMs) {
    const tx = await lockRef.transaction((current) => {
      const now = Date.now();
      if (!current || !current.locked || (now - (current.lockedAt || 0) > 45 * 60 * 1000)) {
        return { locked: true, lockedBy: workerId, lockedAt: now };
      }
      return;
    });
    if (tx.committed && tx.snapshot.exists() && tx.snapshot.val() && tx.snapshot.val().lockedBy === workerId) {
      console.log(`[UPLOAD LOCK] ${workerId} acquired YouTube upload slot successfully!`);
      return true;
    }
    await new Promise(r => setTimeout(r, 10000));
  }
  throw new Error('Timed out waiting for YouTube upload slot.');
}

async function releaseUploadLock(db, workerId) {
  const lockRef = db.ref('state/upload_lock');
  try {
    await lockRef.transaction((current) => {
      if (current && current.lockedBy === workerId) {
        return null;
      }
      return current;
    });
    console.log(`[UPLOAD LOCK] ${workerId} released YouTube upload slot.`);
  } catch (err) {
    console.error('[UPLOAD LOCK] Error releasing lock:', err.message);
  }
}

async function handleLoginRequest() {
  const statusSnap = await db.ref('state/login_status').once('value');
  const status = statusSnap.val();
  console.log(`[DEBUG] Current login_status in DB is: '${status}'`);
  
  if (status !== 'REQUESTED') {
    console.log('[DEBUG] Skipping login flow because status is not REQUESTED.');
    return;
  }
  
  console.log('🔔 Login request received.');
  try {
    await doTeamsLogin(db);
  } catch (error) {
    console.error('Login flow error:', error);
    await db.ref('state/login_status').set('FAILED');
  }
}

async function claimNextWaiting() {
    const snap = await db.ref('live_queue').orderByChild('addedAt').once('value');
    const candidates = [];
    const now = Date.now();
    
    snap.forEach(child => {
        const item = child.val() || {};
        if ((item.status === 'WAITING' || item.status === 'RETRY_REQUESTED') && item.url) {
            if (!item.scheduledTime || now >= item.scheduledTime - (10 * 60 * 1000) || item.status === 'RETRY_REQUESTED') {
                candidates.push({ id: child.key, ...item });
            }
        }
    });
    
    for (const selected of candidates) {
        const itemRef = db.ref(`live_queue/${selected.id}`);
        // Atomic transaction on full object to safely claim item
        const txResult = await itemRef.transaction((current) => {
            if (current === null) return current; // sync initial data from server
            if (current.status === 'WAITING' || current.status === 'RETRY_REQUESTED') {
                current.status = 'STARTING';
                current.startedAt = Date.now();
                current.error = null;
                if (!current.run_url && process.env.GITHUB_REPOSITORY && process.env.GITHUB_RUN_ID) {
                    current.run_url = 'https://github.com/' + process.env.GITHUB_REPOSITORY + '/actions/runs/' + process.env.GITHUB_RUN_ID;
                }
                return current;
            }
            return; // abort if already claimed
        });
        
        if (txResult.committed && txResult.snapshot.exists()) {
            console.log(`✅ Claimed live class [${selected.id}] (${selected.title}) for recording.`);
            return { id: selected.id, ...txResult.snapshot.val() };
        }
    }
    return null;
}

async function getCookies(accountId) {
  const target = accountId && accountId !== 'default' ? accountId : 'teams_creds';
  const snap = await db.ref('config/' + target).once('value');
  const creds = snap.val();
  if (!creds || !Array.isArray(creds.cookies) || !creds.cookies.length) {
    throw new Error('No Teams session cookies found for ' + target + '. Please login from the dashboard first.');
  }
  return creds.cookies;
}

async function processItem(item) {
  const ref = db.ref(`live_queue/${item.id}`);

  if (!item.url || typeof item.url !== 'string' || !item.url.startsWith('http')) {
    const errStr = `Invalid meeting URL: "${String(item.url).slice(0, 50)}..."`;
    console.error(`? Live Class: ${item.title || item.id} failed:`, errStr);
    await ref.update({ status: 'FAILED', error: errStr, updatedAt: Date.now() });
    return;
  }
  const safeName = String(item.title || `live-${item.id}`)
    .replace(/[^a-z0-9._-]+/gi, '_')
    .slice(0, 80);
  const outputPath = path.join(OUTPUT_DIR, `${Date.now()}-${safeName}.mp4`);
  let targetVideoPath = outputPath;
  let skipRecording = false;
  let result = null;

  function findMp4Files(dir) {
    let results = [];
    if (!fs.existsSync(dir)) return results;
    const list = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of list) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        results = results.concat(findMp4Files(full));
      } else if (entry.isFile() && entry.name.endsWith('.mp4') && fs.statSync(full).size > 1024) {
        const lower = entry.name.toLowerCase();
        if (!lower.includes('intro') && !lower.includes('outro')) {
          results.push(full);
        }
      }
    }
    return results;
  }

  // 0. Fast-path: If YouTube video is already uploaded and Solmates upload is missing / requested to retry
  if (item.youtube_url && (item.status === 'RETRY_REQUESTED' || !item.solmates_published)) {
    console.log(`[Fast Path Solmates Retry] Class ${item.title} already uploaded to YouTube (${item.youtube_url}). Publishing to Solmates...`);
    try {
      const isHealthcare = item.course === 'healthcare' || 
                           item.category === 'hc-recorded-class' || 
                           /health|hospital/i.test(item.subject || '') ||
                           /quantitative methods in healthcare|it in healthcare|innovations in healthcare/i.test(item.subject || '');
      const solmatesCategory = isHealthcare ? 'hc-recorded-class' : 'recorded-class';

      let solmatesClient = null;
      const { SolmatesClient } = require('./solmates');
      let adminId = process.env.SOLMATES_ADMIN_ID;
      let password = process.env.SOLMATES_ADMIN_PASSWORD;

      if (!adminId || !password) {
        const cfgSnap = await db.ref('config/solmates').once('value');
        const cfg = cfgSnap.val();
        if (cfg && cfg.adminId && cfg.password) {
          adminId = cfg.adminId;
          password = cfg.password;
        }
      }

      if (adminId && password) {
        solmatesClient = new SolmatesClient(adminId, password);
        await solmatesClient.login();
        
        let customTitle = null;
        try {
          const nextInfo = await solmatesClient.getNextClassInfo(item.semester || 1, item.subject || 'General', new Date(), solmatesCategory);
          customTitle = nextInfo ? nextInfo.solmatesTitle : null;
        } catch (_) {}

        const solRes = await solmatesClient.uploadLecture({
          semester: item.semester || 1,
          subject: item.subject || item.title,
          youtubeUrl: item.youtube_url,
          date: new Date(),
          customTitle: customTitle,
          category: solmatesCategory
        });

        await ref.update({
          status: 'COMPLETED',
          solmates_published: true,
          solmates_title: solRes.title,
          solmates_error: null,
          updatedAt: Date.now()
        });
        console.log(`🎉 [Fast Path] Successfully published to Solmates (${solmatesCategory}): "${solRes.title}"`);
        return;
      } else {
        await ref.update({
          status: 'COMPLETED',
          solmates_published: false,
          solmates_error: 'Solmates credentials not configured in Firebase config/solmates or environment',
          updatedAt: Date.now()
        });
        console.error('[Fast Path] Solmates credentials missing');
        return;
      }
    } catch (solErr) {
      console.error('[Fast Path] Solmates publish failed:', solErr.message);
      await ref.update({
        status: 'COMPLETED',
        solmates_published: false,
        solmates_error: solErr.message,
        updatedAt: Date.now()
      });
      return;
    }
  }

  // 1. Check local disk for existing video backup from previous attempt
  const localBackups = findMp4Files(OUTPUT_DIR);
  if (localBackups.length > 0) {
    targetVideoPath = localBackups[0];
    console.log(`[RETRY] Found local video backup: ${targetVideoPath}`);
    skipRecording = true;
  }

  // 2. Check GitHub Run artifact if run_url exists
  if (!skipRecording && item.run_url) {
    const runMatch = item.run_url.match(/runs\/(\d+)/);
    if (runMatch && runMatch[1]) {
      const runId = runMatch[1];
      console.log(`[RETRY] Attempting to download saved video artifact from GitHub Run ID: ${runId}...`);
      try {
        const { execSync } = require('child_process');
        try {
          execSync(`gh run download ${runId} -n recorded-video --dir "${OUTPUT_DIR}"`, { stdio: 'inherit' });
        } catch(e1) {
          execSync(`gh run download ${runId} --dir "${OUTPUT_DIR}"`, { stdio: 'inherit' });
        }

        const downloadedFiles = findMp4Files(OUTPUT_DIR);
        if (downloadedFiles.length > 0) {
          targetVideoPath = downloadedFiles[0];
          console.log(`[RETRY] Found downloaded video backup: ${targetVideoPath}`);
          skipRecording = true;
        } else {
          console.log('[RETRY] No .mp4 video found in downloaded artifact.');
        }
      } catch (err) {
        console.log('[RETRY] Artifact download via gh CLI failed or unavailable:', err.message);
      }
    }
  }

  try {
    if (!skipRecording) {
      await ref.update({ status: 'OPENING_RECORDING', updatedAt: Date.now() });
      const cookies = await getCookies(item.accountId);
      const target = item.accountId && item.accountId !== 'default' ? item.accountId : 'teams_creds';
      const credsSnap = await db.ref('config/' + target).once('value');
      const creds = credsSnap.val() ? { ...credsSnap.val(), name: target } : null;

      await ref.update({ status: 'RECORDING', updatedAt: Date.now() });
      result = await recordLiveClass(item.url, outputPath, cookies, { 
        maxMs: item.maxMs || MAX_MS,
        scheduledTime: item.scheduledTime || 0,
        resumeTime: item.resumeTime || 0,
        creds: creds,
        onStatus: async (statusStr) => { await ref.update({ status: statusStr, updatedAt: Date.now() }); },
        onFrame: async (b64) => { await ref.update({ live_frame: b64 }); },
        shouldStop: async () => {
          const snap = await ref.once('value');
          if (!snap.exists()) return true; // Item was deleted from dashboard!
          const data = snap.val() || {};
          return data.status === 'STOPPING' || data.status === 'CANCELLED' || data.status === 'STOPPED' || data.status === 'LEAVING_CLASS' || data.manual_leave === true;
        },
        onAuthError: async (b64Image) => {
          await db.ref('state/mfa_screenshot').set(b64Image);
        }
      });

      if (!result || !result.outputPath) {
        throw new Error('Recording ended before output file was created.');
      }
      targetVideoPath = result.outputPath;

      try {
        if (fs.existsSync('intro.mp4')) {
          console.log('[INFO] Normalizing intro.mp4 for concatenation (30 fps, High Profile)...');
          const { execSync } = require('child_process');
          const fps = process.env.RECORDING_FPS || '30';
          const preset = process.env.FFMPEG_PRESET || 'veryfast';
          execSync(`ffmpeg -y -i intro.mp4 -vf "scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2,fps=${fps}" -c:v libx264 -preset ${preset} -profile:v high -level 3.1 -crf 23 -pix_fmt yuv420p -c:a aac -b:a 128k -ar 44100 -ac 2 -movflags +faststart normalized_intro.mp4`, {stdio: 'inherit'});
          
          if (fs.existsSync('normalized_intro.mp4') && targetVideoPath && fs.existsSync(targetVideoPath)) {
            const originalSize = fs.statSync(targetVideoPath).size;
            console.log('[INFO] Concatenating videos...');
            fs.writeFileSync('concat_list.txt', `file 'normalized_intro.mp4'\nfile '${targetVideoPath}'\nfile 'normalized_intro.mp4'\n`);
            const finalPath = targetVideoPath.replace('.mp4', '_final.mp4');
            
            try {
              execSync(`ffmpeg -y -f concat -safe 0 -i concat_list.txt -c copy "${finalPath}"`, {stdio: 'inherit'});
            } catch(ce) {}

            // Verify concatenated size is larger than original video (preventing single intro truncation)
            if (!fs.existsSync(finalPath) || fs.statSync(finalPath).size < originalSize) {
              console.log('[INFO] Stream copy concat incomplete. Running re-encode filter_complex concat...');
              execSync(`ffmpeg -y -i normalized_intro.mp4 -i "${targetVideoPath}" -i normalized_intro.mp4 -filter_complex "[0:v][0:a][1:v][1:a][2:v][2:a]concat=n=3:v=1:a=1[v][a]" -map "[v]" -map "[a]" -c:v libx264 -preset ${preset} -profile:v high -level 3.1 -crf 23 -c:a aac -b:a 128k "${finalPath}"`, {stdio: 'inherit'});
            }

            if (fs.existsSync(finalPath) && fs.statSync(finalPath).size > 1024) {
               fs.renameSync(finalPath, targetVideoPath);
               console.log('[INFO] Successfully attached intro and outro to the class recording!');
            }
          }
        }
      } catch (err) {
        console.error('[ERROR] Failed to concatenate intro/outro:', err);
      }
    }

    await ref.update({ status: 'WAITING_FOR_UPLOAD_SLOT', live_frame: null, updatedAt: Date.now() });
    const workerLockId = `live_${item.id}_${Date.now()}`;
    let youtubeUrl = null;
    let videoTitle = null;
    let solmatesClient = null;
    let solmatesClassInfo = null;

    try {
      await acquireUploadLock(db, workerLockId);
      await ref.update({ status: 'UPLOADING', live_frame: null, upload_progress: 0, updatedAt: Date.now() });

      // Determine Solmates category (Healthcare vs General MBA)
      const isHealthcare = item.course === 'healthcare' || 
                           item.category === 'hc-recorded-class' || 
                           /health|hospital/i.test(item.subject || '') ||
                           /quantitative methods in healthcare|it in healthcare|innovations in healthcare/i.test(item.subject || '');
      const solmatesCategory = isHealthcare ? 'hc-recorded-class' : 'recorded-class';

      let playlistName = null;
      if (typeof item.subject === 'string' && item.subject.trim()) {
        playlistName = item.subject.trim();
        if (isHealthcare && !/health|hospital/i.test(playlistName)) {
          playlistName = `${playlistName} (Healthcare)`;
        }
        if (item.semester && !playlistName.toLowerCase().includes('sem')) {
          playlistName = `${playlistName} (Sem ${item.semester})`;
        }
      }

      // Single source of truth: Decide class number & YouTube title from Solmates.in!
      if (item.semester && item.subject) {
        try {
          const { SolmatesClient } = require('./solmates');
          let adminId = process.env.SOLMATES_ADMIN_ID;
          let password = process.env.SOLMATES_ADMIN_PASSWORD;

          if (!adminId || !password) {
            const cfgSnap = await db.ref('config/solmates').once('value');
            const cfg = cfgSnap.val();
            if (cfg && cfg.adminId && cfg.password) {
              adminId = cfg.adminId;
              password = cfg.password;
            }
          }

          if (adminId && password) {
            solmatesClient = new SolmatesClient(adminId, password);
            await solmatesClient.login();
            solmatesClassInfo = await solmatesClient.getNextClassInfo(item.semester, item.subject, new Date(), solmatesCategory);
            videoTitle = solmatesClassInfo.youtubeTitle;
            console.log(`[YouTube Title from Solmates (${solmatesCategory})] "${videoTitle}" (Class #${solmatesClassInfo.nextClassNum})`);
          }
        } catch (sErr) {
          console.warn('[Solmates Title Prep Warning]:', sErr.message);
        }
      }

      // Fallback: If Solmates title lookup failed or was unavailable, still use short subject code
      if (!videoTitle && item.subject) {
        try {
          const { getShortSubjectCode, formatDateDDMMYYYY } = require('./solmates');
          const shortCode = getShortSubjectCode(item.subject);
          const dateStr = formatDateDDMMYYYY(new Date());
          videoTitle = `${shortCode}..Class(${dateStr})`;
          console.log(`[YouTube Title Fallback from ShortCode] "${videoTitle}"`);
        } catch (_) {}
      }

      if (!videoTitle) {
        videoTitle = item.title || `Live Class - ${new Date().toLocaleDateString('en-IN')}`;
      }

      youtubeUrl = await uploadToYouTube(targetVideoPath, playlistName, async (pct) => {
          await ref.update({ upload_progress: pct, updatedAt: Date.now() });
      }, { videoTitle });
    } finally {
      await releaseUploadLock(db, workerLockId);
    }

    const finalYoutubeUrl = typeof youtubeUrl === 'string' ? youtubeUrl : (youtubeUrl && youtubeUrl.url ? youtubeUrl.url : null);
    await ref.update({
      status: 'COMPLETED',
      youtube_url: finalYoutubeUrl,
      completedAt: Date.now(),
      updatedAt: Date.now(),
      error: null
    });
    console.log(`✅ ${item.title} uploaded: ${finalYoutubeUrl}`);

    // Auto-publish to solmates.in
    if (finalYoutubeUrl && item.semester && item.subject) {
      try {
        const isHealthcare = item.course === 'healthcare' || 
                             item.category === 'hc-recorded-class' || 
                             /health|hospital/i.test(item.subject || '') ||
                             /quantitative methods in healthcare|it in healthcare|innovations in healthcare/i.test(item.subject || '');
        const solmatesCategory = isHealthcare ? 'hc-recorded-class' : 'recorded-class';
        console.log(`[Solmates] Auto-publishing to solmates.in (${solmatesCategory}) for Sem ${item.semester} - ${item.subject}...`);
        if (!solmatesClient) {
          const { SolmatesClient } = require('./solmates');
          let adminId = process.env.SOLMATES_ADMIN_ID;
          let password = process.env.SOLMATES_ADMIN_PASSWORD;
          if (!adminId || !password) {
            const cfgSnap = await db.ref('config/solmates').once('value');
            const cfg = cfgSnap.val();
            if (cfg && cfg.adminId && cfg.password) {
              adminId = cfg.adminId;
              password = cfg.password;
            }
          }
          if (adminId && password) {
            solmatesClient = new SolmatesClient(adminId, password);
            await solmatesClient.login();
          }
        }

        if (solmatesClient) {
          const solRes = await solmatesClient.uploadLecture({
            semester: item.semester,
            subject: item.subject,
            youtubeUrl: finalYoutubeUrl,
            date: new Date(),
            customTitle: solmatesClassInfo ? solmatesClassInfo.solmatesTitle : null,
            category: solmatesCategory
          });
          await ref.update({ solmates_published: true, solmates_title: solRes.title, solmates_error: null });
          console.log(`🎉 [Solmates] Successfully published to solmates.in (${solmatesCategory}): "${solRes.title}"`);
        } else {
          console.log('[Solmates] Credentials not found in env or Firebase. Skipping solmates publish.');
          await ref.update({ solmates_published: false, solmates_error: 'Solmates credentials not configured in Firebase config/solmates or environment' });
        }
      } catch (solErr) {
        console.error('[Solmates] Failed to publish to solmates.in:', solErr.message);
        await ref.update({ solmates_published: false, solmates_error: solErr.message });
      }
    } else if (finalYoutubeUrl && (!item.semester || !item.subject)) {
      console.log('[Solmates] Missing semester or subject. Skipping solmates publish.');
      await ref.update({ solmates_published: false, solmates_error: 'Semester or subject missing for Solmates' });
    }

    if (result && result.wasSplit) {
      const nextPartNum = (item.part || 1) + 1;
      const baseTitle = (item.title || safeName).replace(/ \(Part \d+\)$/, '');
      const newTitle = `${baseTitle} (Part ${nextPartNum})`;
      const newResumeTime = (item.resumeTime || 0) + Math.floor(result.durationRecordedMs / 1000);
      
      await db.ref('live_queue').push({
        url: item.url,
        title: newTitle,
        status: 'WAITING',
        addedAt: Date.now(),
        maxMs: item.maxMs || MAX_MS,
      scheduledTime: item.scheduledTime || 0,
        resumeTime: newResumeTime,
        part: nextPartNum
      });
      console.log(`📝 Queued next part: ${newTitle} starting at ${newResumeTime}s`);
    }
  } catch (error) {
    console.error(`❌ ${item.title} failed:`, error);
    const message = String(error?.message || error).slice(0, 1000);
    const needsLogin = /session|login|signed in|authentication/i.test(message);
    await ref.update({
      status: needsLogin ? 'TEAMS_LOGIN_REQUIRED' : 'FAILED',
      live_frame: null,
      error: message,
      updatedAt: Date.now()
    });
  } finally {
    try { if (fs.existsSync(outputPath)) { fs.renameSync(outputPath, 'fallback_video.mp4'); } } catch (_) {}
  }
}

async function workerLoop() {
  if (workerRunning) return;
  workerRunning = true;
  try {
    while (true) {
      await handleLoginRequest();
      const item = await claimNextWaiting();
      if (!item) break;
      await processItem(item);
    }
  } finally {
    workerRunning = false;
  }
}

async function start() {
  console.log("Starting worker loop...");
  await workerLoop();
  console.log("Queue is empty. Exiting gracefully to save runner minutes.");
  process.exit(0);
}

start().catch(error => {
  console.error("Fatal error in worker:", error);
  process.exit(1);
});




