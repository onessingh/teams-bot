const { chromium } = require('playwright');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

async function waitVisible(locator, timeoutMs = 4000) {
  try {
    await locator.first().waitFor({ state: 'visible', timeout: timeoutMs });
    return true;
  } catch (_) {
    return false;
  }
}

async function isOnScreenInput(locator, timeoutMs = 2000) {
  if (!(await waitVisible(locator, timeoutMs))) return false;
  try {
    const el = locator.first();
    const cls = (await el.getAttribute('class')) || '';
    const ariaHidden = (await el.getAttribute('aria-hidden')) || '';
    if (cls.includes('moveOffScreen') || ariaHidden === 'true') return false;
    const box = await el.boundingBox();
    return !!(box && box.width > 20 && box.height > 10 && box.x >= 0 && box.y >= 0);
  } catch (_) {
    return false;
  }
}

function runFfmpeg(args) {
  return new Promise((resolve, reject) => {
    const proc = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    proc.stderr.on('data', d => { stderr += d.toString(); });
    proc.stdout.on('data', d => process.stdout.write(d));
    proc.on('error', reject);
    proc.on('close', code => code === 0 ? resolve() : reject(new Error(`ffmpeg exited with code ${code}: ${stderr.slice(-4000)}`)));
  });
}

async function startRecorder(outputPath, maxMs) {
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });

  const durationSeconds = Math.max(1, Math.floor(maxMs / 1000));
  const display = process.env.DISPLAY || ':99';
  const pulseSource = process.env.PULSE_CAPTURE_SOURCE || 'teams_sink.monitor';

  // Capture the virtual X display and the monitor of the dedicated PulseAudio sink.
  // The workflow creates both before starting this Node process.
  const args = [
    '-y',
    '-thread_queue_size', '4096',
    '-f', 'x11grab',
    '-draw_mouse', '0',
    '-video_size', process.env.RECORDING_SIZE || '1280x720',
    '-framerate', process.env.RECORDING_FPS || '30',
    '-i', display,
    '-thread_queue_size', '4096',
    '-f', 'pulse',
    '-i', pulseSource,
    '-t', String(durationSeconds),
    '-c:v', 'libx264',
    '-preset', process.env.FFMPEG_PRESET || 'veryfast',
    '-crf', process.env.FFMPEG_CRF || '23',
    '-vf', 'crop=1280:720:0:85,scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2',
    '-pix_fmt', 'yuv420p',
    '-c:a', 'aac',
    '-b:a', process.env.FFMPEG_AUDIO_BITRATE || '128k', '-ar', '44100', '-ac', '2',
    '-movflags', 'frag_keyframe+empty_moov',
    outputPath
  ];

  console.log(`🎥 Starting capture: ${outputPath}`);
  console.log(`   DISPLAY=${display}`);
  console.log(`   PULSE_CAPTURE_SOURCE=${pulseSource}`);
  console.log(`   max duration=${durationSeconds}s`);

  const proc = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] });
  proc.stdout.on('data', d => process.stdout.write(d));
  proc.stderr.on('data', d => process.stderr.write(d));

  return proc;
}

async function stopRecorder(proc) {
  return new Promise((resolve) => {
    if (!proc) return resolve();
    let resolved = false;
    const finish = () => { if (!resolved) { resolved = true; resolve(); } };
    proc.on('close', finish);
    proc.on('exit', finish);
    try { proc.kill('SIGINT'); } catch(e){}
    setTimeout(() => {
      try { process.kill(proc.pid, 'SIGKILL'); } catch(e){}
      finish();
    }, 5000);
  });
}

async function clickPlay(page) {
  // Use exact matches to avoid clicking "Playlist" in SharePoint sidebar
  const selectors = [
    'button[aria-label="Play" i]',
    'button[aria-label="Play video" i]',
    '[role="button"][aria-label="Play" i]',
    'button[title="Play" i]',
    'button[data-tid="play-button"]'
  ];

  for (const selector of selectors) {
    try {
      const locator = page.locator(selector).first();
      if (await locator.isVisible({ timeout: 1500 })) {
        await locator.click({ timeout: 3000 });
        console.log(`▶️ Clicked playback control: ${selector}`);
        return true;
      }
    } catch (_) {}
  }

  // If Teams exposes a native HTML5 video element, request playback through
  // the page's normal playback API. This does not download or extract the file.
  try {
    const played = await page.evaluate(() => {
      const videos = Array.from(document.querySelectorAll('video'));
      const video = videos.find(v => v.readyState >= 2) || videos[0];
      if (!video) return false;
      video.muted = false;
      const p = video.play();
      return p && typeof p.then === 'function' ? true : true;
    });
    if (played) {
      console.log('▶️ Requested playback on HTML5 video element.');
      return true;
    }
  } catch (_) {}

  return false;
}

async function waitForPlayback(page, timeoutMs = 15000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try {
      const info = await page.evaluate(() => {
        const videos = Array.from(document.querySelectorAll('video'));
        const v = videos.find(x => !x.paused && x.currentTime > 0) || videos.find(x => x.readyState >= 2);
        if (!v) return { found: false };
        return { found: true, playing: !v.paused, currentTime: v.currentTime, duration: v.duration };
      });
      if (info.found && (info.playing || info.currentTime > 0)) return info;
    } catch (_) {}
    await sleep(1000);
  }
  return null;
}

async function attemptDirectDownload(page, outputPath) {
  console.log('🔍 Checking if direct Download option is available on OneDrive / SharePoint / Stream...');

  const topSelectors = [
    'button[data-automationid="downloadCommand"]',
    'button[name="Download" i]',
    'button[aria-label="Download" i]',
    'button[title="Download" i]',
    'button:has-text("Download")'
  ];

  let topBtn = null;
  for (const sel of topSelectors) {
    try {
      const loc = page.locator(sel).first();
      if (await loc.isVisible({ timeout: 1500 })) {
        topBtn = loc;
        console.log(`⚡ Found toolbar download button: "${sel}"`);
        break;
      }
    } catch (_) {}
  }

  if (!topBtn) {
    const moreBtn = page.locator('button[data-automationid="moreActions"], button[aria-label="More" i], button[aria-label="See more" i], button:has([data-icon-name="More"])').first();
    try {
      if (await moreBtn.isVisible({ timeout: 1500 })) {
        console.log('Opening More menu...');
        await moreBtn.click();
        await page.waitForTimeout(800);
        for (const sel of topSelectors) {
          const loc = page.locator(sel).first();
          if (await loc.isVisible({ timeout: 1000 })) {
            topBtn = loc;
            console.log(`⚡ Found toolbar download button in overflow: "${sel}"`);
            break;
          }
        }
      }
    } catch (_) {}
  }

  if (!topBtn) {
    console.log('[INFO] No direct download button found on page.');
    return false;
  }

  const downloadDir = path.dirname(outputPath);
  fs.mkdirSync(downloadDir, { recursive: true });

  try {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Page.setDownloadBehavior', {
      behavior: 'allow',
      downloadPath: downloadDir
    });
    console.log('✅ CDP Download behavior set to allow.');
  } catch (cdpErr) {
    console.log('[WARN] CDP setDownloadBehavior warning:', cdpErr.message);
  }

  console.log('Clicking toolbar download button...');
  await topBtn.click();
  await page.waitForTimeout(1000);

  // Check if confirmation modal appears
  const modalBtn = page.locator('[role="dialog"] button:has-text("Download"), .ms-Dialog button:has-text("Download")').last();
  try {
    if (await modalBtn.isVisible({ timeout: 5000 })) {
      console.log('Found modal confirmation! Clicking modal Download button...');
      await modalBtn.click();
    }
  } catch (_) {}

  // Monitor directory for the downloading / completed file
  console.log('Waiting for downloaded file to finish...');
  const startTime = Date.now();
  let lastSize = -1;
  let stableCount = 0;

  while (Date.now() - startTime < 300000) { // up to 5 minutes
    await page.waitForTimeout(3000);
    const files = fs.readdirSync(downloadDir);
    
    // Look for file
    const targetFile = files.find(f => /Meeting Recording|\.mp4|\.crdownload/i.test(f));
    if (targetFile) {
      const fullPath = path.join(downloadDir, targetFile);
      const currentSize = fs.statSync(fullPath).size;
      const mb = (currentSize / (1024 * 1024)).toFixed(2);
      console.log(`[Progress] Download file: ${targetFile} (${mb} MB)`);

      if (targetFile.endsWith('.crdownload')) {
        if (currentSize > 5 * 1024 * 1024 && currentSize === lastSize) {
          stableCount++;
          if (stableCount >= 3) {
            console.log('File size stable! Transfer complete. Renaming to outputPath...');
            fs.copyFileSync(fullPath, outputPath);
            try { fs.unlinkSync(fullPath); } catch (_) {}
            return true;
          }
        } else {
          stableCount = 0;
        }
        lastSize = currentSize;
      } else if (targetFile.endsWith('.mp4') && currentSize > 5 * 1024 * 1024) {
        console.log(`🎉 Download finished naturally as .mp4! Renaming to outputPath...`);
        if (fullPath !== outputPath) {
          fs.copyFileSync(fullPath, outputPath);
          try { fs.unlinkSync(fullPath); } catch (_) {}
        }
        return true;
      }
    }
  }

  console.log('[INFO] Direct download timed out or incomplete. Proceeding with real-time video capture.');
  return false;
}

async function recordClass(url, outputPath, cookies, options = {}) {
  const maxMs = options.maxMs || Number(process.env.MAX_RECORDING_MS || 7200000);
  let browser;
  let ffmpeg;

  try {
    browser = await chromium.launch({
      headless: false,
      channel: 'chrome',
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--autoplay-policy=no-user-gesture-required',
        '--disable-gpu',
        '--disable-dev-shm-usage',
        '--window-size=1280,805',
        '--app=data:text/html,<html></html>',
        '--kiosk',
        '--start-fullscreen',
        '--window-position=0,0',
        '--disable-infobars',
        '--disable-background-timer-throttling',
        '--disable-backgrounding-occluded-windows',
        '--disable-renderer-backgrounding'
      ]
    });

    let parsedStorageState = undefined;
    if (options.storageState) {
      try {
        parsedStorageState = typeof options.storageState === 'string'
          ? JSON.parse(options.storageState)
          : options.storageState;
      } catch (_) {}
    }

    const contextOptions = {
      viewport: null,
      acceptDownloads: true
    };
    if (parsedStorageState && typeof parsedStorageState === 'object') {
      contextOptions.storageState = parsedStorageState;
    }

    const context = await browser.newContext(contextOptions);

    if (Array.isArray(cookies) && cookies.length) {
      await context.addCookies(cookies);
    }

    const page = await context.newPage();
    page.on('console', msg => console.log(`[Teams] ${msg.text()}`));
    page.on('pageerror', err => console.log(`[Teams pageerror] ${err.message}`));

    console.log('[DEBUG] Warming up MS Teams session to refresh SSO tokens...');
    await page.goto('https://teams.microsoft.com', { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
    await page.waitForTimeout(5000);

    console.log('?? Opening Teams recording...');
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 90000 });
    await page.waitForTimeout(8000);

    if (/login|signin|authorize|mysignins/i.test(page.url())) {
      console.log('[DEBUG] Hit login page during recording. Attempting to bypass SSO or re-enter credentials...');
      let passwordAttempted = false;
      let passwordRejectedMsg = '';

      for (let step = 0; step < 8; step++) {
        const currentUrl = page.url();
        if (!/login|signin|authorize|mysignins/i.test(currentUrl)) {
          console.log('[DEBUG] Redirected out of login page successfully:', currentUrl);
          break;
        }

        const bodyText = await page.locator('body').innerText().catch(() => '');
        const bodyLower = bodyText.toLowerCase();
        console.log(`[DEBUG] Login step ${step + 1} screen text:`, bodyText.substring(0, 220).replace(/\n/g, ' '));

        // 0. Check if Microsoft explicitly rejected the password or account
        const pwdErrLoc = page.locator('#passwordError, #usernameError, [data-bind*="passwordError"]');
        if (await waitVisible(pwdErrLoc, 500)) {
          passwordRejectedMsg = (await pwdErrLoc.first().innerText().catch(() => '')).trim();
          if (passwordRejectedMsg) {
            console.log('[DEBUG] Microsoft error banner detected:', passwordRejectedMsg);
            break;
          }
        }
        if (bodyLower.includes('your account or password is incorrect') || bodyLower.includes('account has been locked')) {
          passwordRejectedMsg = 'Microsoft rejected the saved email/password.';
          break;
        }

        // 1. Handle "Pick an account"
        const emailLower = (options.creds?.email || '').toLowerCase();
        const specificTile = emailLower ? page.locator(`.table[role="button"]:has-text("${options.creds.email}"), [data-test-id*="${options.creds.email}" i]`).first() : null;
        const genericTile = page.locator('.tile-container .table[role="button"], .tile-container, .table[role="button"]').first();
        if (bodyLower.includes('pick an account') && ((specificTile && await waitVisible(specificTile, 1500)) || await waitVisible(genericTile, 1500))) {
          const targetTile = (specificTile && await specificTile.count().catch(() => 0) > 0) ? specificTile : genericTile;
          console.log('[DEBUG] Found account tile, clicking...');
          await targetTile.click({ force: true });
          await page.waitForTimeout(2500);
          continue;
        }

        // 2. Handle "Use your password" bypass button if Microsoft prefers passkey/app/code
        const bypassBtn = page.locator('#idA_PWD_SwitchToPassword, #idA_PWD_SwitchToCredPicker, button:has-text("Use your password"), a:has-text("Use your password"), span:has-text("Use your password")').first();
        if (await waitVisible(bypassBtn, 1500)) {
          console.log('[DEBUG] Found "Use your password" bypass button, clicking...');
          await bypassBtn.click({ force: true });
          await page.waitForTimeout(2500);
          continue;
        }

        // 3. Handle Password input FIRST (before email, because Microsoft keeps hidden loginfmt in DOM on password screen)
        const passInput = page.locator('#passwordEntry, input[type="password"], input[name="passwd"], #i0118').first();
        if (options.creds && options.creds.password && await isOnScreenInput(passInput, 4000)) {
          if (passwordAttempted) {
            console.log('[DEBUG] Still on password field after submitting once — waiting briefly for redirect or error...');
            await page.waitForTimeout(3000);
            continue;
          }
          console.log('[DEBUG] Password requested, filling...');
          await passInput.focus();
          await passInput.fill(options.creds.password);
          passwordAttempted = true;
          await page.waitForTimeout(400);
          const submitBtn = page.locator('input[type="submit"], button[type="submit"], #idSIButton9, button:has-text("Sign in")').first();
          if (await waitVisible(submitBtn, 2000)) {
            await submitBtn.click({ force: true });
          } else {
            await passInput.press('Enter');
          }
          await page.waitForTimeout(3500);
          continue;
        }

        // 4. Handle Email ONLY if truly on Email screen and NOT on password/KMSI screen
        const emailInput = page.locator('input[type="email"], input[name="loginfmt"], #i0116').first();
        if (options.creds && options.creds.email && !bodyLower.includes('enter password') && !bodyLower.includes('stay signed in') && await isOnScreenInput(emailInput, 1500)) {
          console.log('[DEBUG] Email requested, filling...');
          await emailInput.fill(options.creds.email);
          await page.locator('input[type="submit"], button[type="submit"], #idSIButton9, button:has-text("Next")').first().click({ force: true });
          await page.waitForTimeout(2500);
          continue;
        }

        // 5. Handle "Stay signed in?"
        const kmsiYes = page.locator('#idSIButton9, input[value="Yes"], button:has-text("Yes")').first();
        if ((bodyLower.includes('stay signed in') || await waitVisible(page.locator('#KmsiDescription'), 500)) && await waitVisible(kmsiYes, 3000)) {
          console.log('[DEBUG] Clicking Yes on Stay Signed In...');
          await kmsiYes.click({ force: true });
          await page.waitForTimeout(3500);
          continue;
        }

        // 6. Handle "Let's keep your account secure" / mysignins MFA Setup skip
        const skipBtn = page.locator('#btnAskLater, a:has-text("Ask later"), button:has-text("Ask later"), a:has-text("Skip"), button:has-text("Skip"), a:has-text("Cancel")').first();
        if (await waitVisible(skipBtn, 2000)) {
          console.log('[DEBUG] Found Skip/Ask later button for security setup, clicking...');
          await skipBtn.click({ force: true });
          await page.waitForTimeout(3500);
          continue;
        }

        // Wait a little in case redirect is in progress
        await page.waitForTimeout(2500);
      }

      await page.waitForTimeout(3000);

      if (/login|signin|authorize|mysignins/i.test(page.url())) {
        console.log('[DEBUG] Still stuck on login page. Capturing visual debugger screenshot...');
        if (options.onAuthError) {
          try {
            const screenshotBuffer = await page.screenshot({ fullPage: false });
            const base64Image = "data:image/png;base64," + screenshotBuffer.toString('base64');
            await options.onAuthError(base64Image);
          } catch (scrErr) {
            console.log('[DEBUG] Failed to take screenshot', scrErr);
          }
        }
        let reason = passwordRejectedMsg || "Unknown login prompt";
        if (!passwordRejectedMsg) {
          try {
              const finalBody = await page.locator('body').innerText();
              const cleanText = finalBody.replace(/\s+/g, ' ').trim();
              if (cleanText.includes("Let's keep your account secure") || cleanText.includes("more information required")) {
                  reason = "Microsoft is demanding MFA/Security Info Setup (Verify phone/app in incognito).";
              } else if (cleanText.includes("Enter password")) {
                  reason = passwordAttempted ? "Password rejected or expired." : "Could not submit saved password on login page.";
              } else if (cleanText.includes("Approve sign in")) {
                  reason = "Stuck waiting for Microsoft Authenticator app approval.";
              } else {
                  reason = cleanText.substring(0, 120) + "...";
              }
          } catch(e) {}
        }
        
        throw new Error(`Teams Login Blocked: ${reason} (Re-login from the dashboard)`);
      }

      // Login/SSO succeeded! Save refreshed cookies & storageState back to Firebase so next run doesn't re-prompt
      if (options.onSessionRefreshed) {
        try {
          const freshCookies = await context.cookies();
          const freshStorage = await context.storageState();
          await options.onSessionRefreshed({ cookies: freshCookies, storageState: freshStorage });
        } catch (saveErr) {
          console.log('[DEBUG] Note: Failed to persist refreshed session:', saveErr.message);
        }
      }
    } else if (options.onSessionRefreshed) {
      // Even when warm-up + SharePoint SSO redirected silently without login prompt, persist fresh SharePoint cookies
      try {
        const freshCookies = await context.cookies();
        const freshStorage = await context.storageState();
        await options.onSessionRefreshed({ cookies: freshCookies, storageState: freshStorage });
      } catch (_) {}
    }

    await page.bringToFront();
    await page.waitForTimeout(3000);

    // ⚡ Attempt direct download first (if account has download permissions e.g. Naveen ID)
    try {
      const downloadedDirectly = await attemptDirectDownload(page, outputPath);
      if (downloadedDirectly) {
        console.log(`⚡ Direct download succeeded! Skipping real-time screen recording.`);
        return { 
          outputPath, 
          wasSplit: false, 
          durationRecordedMs: 0, 
          directDownload: true 
        };
      }
    } catch (dErr) {
      console.log('[INFO] Direct download attempt skipped:', dErr.message);
    }

    const clicked = await clickPlay(page);

        // Force absolute fullscreen on the video element via DOM injection
    try {
      await page.evaluate(() => {
        const v = document.querySelector('video');
        if (v) {
          v.style.position = 'fixed';
          v.style.top = '0';
          v.style.left = '0';
          v.style.width = '100vw';
          v.style.height = '100vh';
          v.style.zIndex = '2147483647';
          v.style.backgroundColor = 'black';
          v.style.objectFit = 'contain';
          v.controls = false;
        }
        // Force hide everything else
        const style = document.createElement('style');
        style.textContent = '* { cursor: none !important; } [data-testid="player-controls"], .mejs-controls, .vjs-control-bar, [data-tid*="notification"], [data-tid*="toast"], [data-tid*="banner"], [role="alert"], [role="status"], .ts-toast-notification { display: none !important; opacity: 0 !important; visibility: hidden !important; pointer-events: none !important; height: 0 !important; }';
        document.head.appendChild(style);
      });
    } catch(e) {}

    // Hide video player timeline by moving mouse to top-left corner
    await page.mouse.move(0, 0);

    const playback = await waitForPlayback(page, 15000);
    if (!clicked && !playback) {
      throw new Error('Could not start Teams playback. Check the recording URL and saved Teams session.');
    }

    const resumeTime = options.resumeTime || 0;
    if (resumeTime > 0) {
      console.log(`⏩ Forwarding video to ${resumeTime} seconds...`);
      await page.evaluate((sec) => {
        const v = Array.from(document.querySelectorAll('video')).find(x => x.readyState >= 2) || document.querySelector('video');
        if (v) v.currentTime = sec;
      }, resumeTime);
      await sleep(8000); // Wait for buffer after seek
    }

    // Refetch duration to determine if we need to chunk
    const actualDuration = await page.evaluate(() => {
      const v = Array.from(document.querySelectorAll('video')).find(x => x.readyState >= 2) || document.querySelector('video');
      return v ? v.duration : 0;
    });

    const CHUNK_LIMIT_MS = 14400 * 1000; // 4 hours in ms
    let timeLeftMs = maxMs; 
    if (actualDuration > 0) {
      timeLeftMs = Math.max(0, (actualDuration - resumeTime) * 1000);
    }
    
    let recordMs = maxMs;
    let wasSplit = false;
    
    if (timeLeftMs > CHUNK_LIMIT_MS) {
      recordMs = CHUNK_LIMIT_MS;
      wasSplit = true;
      console.log(`✂️ Video has ${(timeLeftMs/3600000).toFixed(1)}h left. Chunking to 4 hours.`);
    } else {
      recordMs = Math.min(timeLeftMs, maxMs);
    }

    // Start capture
    ffmpeg = await startRecorder(outputPath, recordMs);

    console.log('⏺️ Recording in progress...');
    await sleep(5000); // Wait a bit for playback to stabilize

    // Smart monitoring loop instead of a blind sleep
    const startTime = Date.now();
    let loopCount = 0;
    while (Date.now() - startTime < recordMs) {
      await sleep(10000); // check every 10 seconds
      loopCount++;

      // Anti-Idle: Move mouse randomly every 5 minutes to prevent MS Teams "Are you still watching?" popup
      if (loopCount % 30 === 0) {
        try {
          await page.mouse.move(100 + Math.random() * 500, 100 + Math.random() * 500);
          await page.waitForTimeout(500);
          await page.mouse.move(0, 0); // Hide timeline again
        } catch (e) {}
      }
      
      try {
        const isEnded = await page.evaluate(() => {
          const videos = Array.from(document.querySelectorAll('video'));
          const v = videos.find(x => x.currentTime > 0) || videos[0];
          if (!v) return false;
          // Video is considered ended if it hit the 'ended' state, paused near the end, or reached full duration
          return v.ended || (v.duration > 0 && v.currentTime >= v.duration - 1) || (v.paused && v.currentTime > 0 && Math.abs(v.duration - v.currentTime) < 3);
        });
        
        if (isEnded) {
          console.log('✅ Video playback has finished naturally. Stopping recording early.');
          wasSplit = false; // Finished naturally, no next part needed
          break;
        }
      } catch (err) {
        // Ignore evaluation errors
      }
    }

    await stopRecorder(ffmpeg);
    ffmpeg = null;

    if (!fs.existsSync(outputPath) || fs.statSync(outputPath).size < 1024) {
      throw new Error('Recording file was not created or is empty.');
    }

    console.log(`✅ Recording saved: ${outputPath} (${fs.statSync(outputPath).size} bytes)`);
    return { outputPath, wasSplit, durationRecordedMs: recordMs };
  } finally {
    if (ffmpeg) await stopRecorder(ffmpeg).catch(() => {});
    if (browser) {
      const bTimeout = setTimeout(() => { try { browser.process().kill('SIGKILL'); } catch(e){} }, 8000);
      await browser.close().catch(()=>{});
      clearTimeout(bTimeout);
    }
  }
}

module.exports = { recordClass };













