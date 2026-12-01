import { initializeApp } from "https://www.gstatic.com/firebasejs/10.8.1/firebase-app.js";
import { getDatabase, ref, push, onValue, set, remove, update } from "https://www.gstatic.com/firebasejs/10.8.1/firebase-database.js";

const firebaseConfig = {
    apiKey: "AIzaSyDfUN-6PfOIQJnUbiXnQTcbyG9OS_lU4u0",
    authDomain: "teams-class-bot.firebaseapp.com",
    databaseURL: "https://teams-class-bot-default-rtdb.firebaseio.com",
    projectId: "teams-class-bot",
    storageBucket: "teams-class-bot.firebasestorage.app",
    messagingSenderId: "598148324415",
    appId: "1:598148324415:web:4aeefd227685c779006c8a"
};

const app = initializeApp(firebaseConfig);
const db = getDatabase(app);

const addBtn = document.getElementById('add-btn');
const linkInput = document.getElementById('teams-link');
const durationInput = document.getElementById('teams-duration');
const queueList = document.getElementById('queue-list');
const teamsStatus = document.getElementById('teams-status');

// Login UI elements
const settingsBtn = document.getElementById('settings-btn');
const loginModal = document.getElementById('login-modal');
const closeModalBtn = document.getElementById('close-modal-btn');
const startLoginBtn = document.getElementById('start-login-btn');
const msEmail = document.getElementById('ms-email');
const msPassword = document.getElementById('ms-password');
const mfaSection = document.getElementById('mfa-section');
const mfaStatusText = document.getElementById('mfa-status-text');
const mfaScreenshot = document.getElementById('mfa-screenshot');

// Modal logic
settingsBtn.addEventListener('click', () => {
    loginModal.classList.add('active');
});

closeModalBtn.addEventListener('click', () => {
    loginModal.classList.remove('active');
    mfaSection.classList.add('hidden');
});

// Add link to queue
addBtn.addEventListener('click', () => {
    const url = linkInput.value.trim();
    const durationMins = parseInt(durationInput.value) || 300; // default 5 hours
    const maxMs = durationMins * 60 * 1000;
    
    if(url) {
        const recordedAccountSelect = document.getElementById('recorded-account');
        const accountId = recordedAccountSelect ? recordedAccountSelect.value : 'default';
        const course = document.getElementById('vod-course')?.value || 'general';
        const category = course === 'healthcare' ? 'hc-recorded-class' : 'recorded-class';
        const subject = document.getElementById('vod-subject')?.value || '';
        const semester = document.getElementById('vod-semester')?.value || '';
        
        const coursePrefix = course === 'healthcare' ? 'MBA-HC ' : '';
        const titleStr = (semester && subject) 
            ? `${coursePrefix}Sem-${semester}: ${subject}` 
            : (subject || (semester ? `${coursePrefix}Sem-${semester}` : '') || ('Class ' + new Date().toLocaleString()));

        push(ref(db, 'queue'), {
            title: titleStr,
            course: course,
            category: category,
            subject: subject,
            semester: semester,
            url: url,
            status: 'WAITING',
            maxMs: maxMs,
            addedAt: Date.now(),
            accountId: accountId
        });
        linkInput.value = '';
    }
});

// Handle Leave and Delete clicks
queueList.addEventListener('click', async (e) => {
    if (e.target.closest('.leave-btn')) {
        const btn = e.target.closest('.leave-btn');
        const id = btn.getAttribute('data-id');
        if (confirm('Are you sure you want the bot to leave this class now?\n\nRecording will be stopped, saved, and uploaded automatically.')) {
            btn.disabled = true;
            btn.textContent = 'Leaving...';
            btn.className = 'text-white font-bold bg-gray-500 px-2.5 py-1 rounded-lg text-[10px] uppercase tracking-wider cursor-not-allowed';
            await update(ref(db, `queue/${id}`), {
                manual_leave: true,
                status: 'LEAVING_CLASS'
            });
        }
        return;
    }
    if (e.target.closest('.delete-btn')) {
        const btn = e.target.closest('.delete-btn');
        const id = btn.getAttribute('data-id');
        if (confirm("Are you sure you want to delete this class?")) {
            remove(ref(db, `queue/${id}`));
        }
    }
});

// Helper for status colors
function getStatusColor(status) {
    if(status === 'COMPLETED') return 'text-green-600';
    if(status === 'RECORDING') return 'text-red-600 animate-pulse';
    if(status === 'UPLOADING') return 'text-amber-500';
    if(status === 'FAILED') return 'text-red-600';
    return 'text-blue-600';
}

function escapeHtml(str) {
    if (!str) return '';
    return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#039;');
}

// Helper for Solmates publishing status
function getSolmatesStatus(item) {
    if (item.solmates_published === true) {
        return { isSuccess: true, isFailed: false, error: null, title: item.solmates_title || null };
    }
    // Only flag as not uploaded when class has finished recording / uploaded to YouTube or marked COMPLETED
    if (item.status === 'COMPLETED' || item.youtube_url) {
        const isFailed = item.solmates_published === false || !!item.solmates_error || (!item.solmates_published && item.status === 'COMPLETED');
        if (isFailed) {
            let errorMsg = item.solmates_error || 'Not uploaded to Solmates website';
            if (errorMsg.includes('<!DOCTYPE') || errorMsg.includes('<html') || errorMsg.includes('Just a moment...') || errorMsg.includes('challenge-platform') || errorMsg.includes('challenges.cloudflare.com')) {
                errorMsg = 'Cloudflare verification challenge / bot check triggered on solmates.in. Click "🔄 Retry Solmates Upload" to re-try.';
            } else if (errorMsg.length > 250) {
                errorMsg = errorMsg.slice(0, 250) + '...';
            }
            return {
                isSuccess: false,
                isFailed: true,
                error: errorMsg,
                title: null
            };
        }
    }
    return { isSuccess: false, isFailed: false, error: null, title: null };
}

// Listen to Queue
let queueItemsData = [];
onValue(ref(db, 'queue'), (snapshot) => {
    queueList.innerHTML = '';
    queueItemsData = [];
    let hasItems = false;
    
    snapshot.forEach((childSnapshot) => {
        hasItems = true;
        const item = childSnapshot.val();
        item.id = childSnapshot.key;
        queueItemsData.push(item);
        
        let linkHtml = '';
        if (item.run_url) { linkHtml += `<a href="${item.run_url}" target="_blank" class="mt-2 inline-flex items-center text-xs font-bold text-gray-700 hover:text-gray-900 bg-gray-100 hover:bg-gray-200 px-3 py-1.5 rounded-md transition-colors mr-2">📦 Download Backup</a>`; }
        if ((item.status === 'FAILED' || item.error) && !item.youtube_url) {
            linkHtml += `<button onclick="retryVodUpload('${item.id}')" class="mt-2 inline-flex items-center text-xs font-bold text-amber-700 hover:text-amber-800 bg-amber-50 hover:bg-amber-100 px-3 py-1.5 rounded-md transition-colors mr-2 cursor-pointer">🔄 Retry YouTube Upload</button>`;
        }
        if (item.youtube_url) {
            linkHtml += `<a href="${item.youtube_url}" target="_blank" class="mt-2 inline-flex items-center gap-1.5 text-xs font-bold text-indigo-700 hover:text-indigo-800 bg-indigo-50 hover:bg-indigo-100 px-3 py-1.5 rounded-lg border border-indigo-200 transition-colors">▶️ Watch on Solmates</a>`;
        }
        
        const solmatesState = getSolmatesStatus(item);
        if (solmatesState.isFailed && item.youtube_url) {
            linkHtml += `<button onclick="retrySolmates('${item.id}', 'queue')" class="mt-2 inline-flex items-center gap-1.5 text-xs font-bold text-amber-800 hover:text-amber-900 bg-amber-100 hover:bg-amber-200 px-3 py-1.5 rounded-lg border border-amber-300 transition-colors mr-2 cursor-pointer shadow-xs">🔄 Retry Solmates Upload</button>`;
        }

        let solmatesBadgeHtml = '';
        let solmatesAlertHtml = '';
        if (solmatesState.isFailed) {
            solmatesBadgeHtml = `<span class="px-2 py-0.5 rounded text-[10px] font-black uppercase tracking-wider bg-amber-100 text-amber-800 border border-amber-300 flex items-center gap-1 shrink-0" title="${escapeHtml(solmatesState.error)}">⚠️ Solmates: Not Uploaded</span>`;
            solmatesAlertHtml = `
                <div class="mt-2.5 p-2.5 bg-amber-50 border border-amber-200 rounded-lg text-amber-900 text-xs flex items-start gap-2 shadow-xs">
                    <span class="text-amber-600 text-base leading-none shrink-0 mt-0.5">⚠️</span>
                    <div class="flex-1 min-w-0">
                        <div class="font-bold flex items-center justify-between">
                            <span>Solmates Website: Not Uploaded</span>
                        </div>
                        <div class="text-[11px] text-amber-800 mt-0.5 break-words">
                            ${solmatesState.error ? `Error: ${escapeHtml(solmatesState.error)}` : 'Video uploaded to YouTube, but could not be added to Solmates website.'}
                        </div>
                    </div>
                </div>
            `;
        } else if (solmatesState.isSuccess) {
            solmatesBadgeHtml = `<span class="px-2 py-0.5 rounded text-[10px] font-bold bg-emerald-50 text-emerald-700 border border-emerald-200 flex items-center gap-1 shrink-0" title="${escapeHtml(solmatesState.title || 'Uploaded to Solmates')}">🌐 Solmates: Uploaded</span>`;
        }
        
        let statusText = item.status || 'WAITING';
        if (item.error) {
            linkHtml += `<div class="mt-2 text-[10px] text-red-500 font-medium bg-red-50 p-2 rounded border border-red-100">${item.error}</div>`;
        }

        if (item.status === 'UPLOADING') {
            statusText = `UPLOADING (${item.upload_progress || 0}%)`;
        }
        
        const statusColor = getStatusColor(item.status);
        
        const html = `
            <li class="queue-item bg-white p-4 border border-gray-100 rounded-xl shadow-sm relative group">
                <div class="flex items-start justify-between gap-3 mb-2">
                    <div class="flex-1 min-w-0">
                        <span class="font-bold text-sm text-gray-800 block truncate" title="${item.title}">${item.title}</span>
                    </div>
                    <button class="delete-btn text-gray-400 hover:text-red-600 hover:bg-red-50 p-1.5 rounded-lg border border-transparent hover:border-red-200 transition-all shrink-0 cursor-pointer flex items-center justify-center" data-id="${item.id}" title="Delete class">
                        <svg class="w-4 h-4 pointer-events-none" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                            <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
                        </svg>
                    </button>
                </div>
                <div class="mb-2 flex items-center gap-2 flex-wrap">
                    <span class="text-[11px] font-black uppercase tracking-wider ${statusColor} shrink-0" id="status-${item.id}">${statusText}</span>
                    ${solmatesBadgeHtml}
                    ${(item.course === 'healthcare' || item.category === 'hc-recorded-class' || (item.title && item.title.includes('MBA-HC'))) ? '<span class="text-[10px] bg-emerald-50 text-emerald-700 px-2 py-0.5 rounded font-bold border border-emerald-200">🏥 MBA-HC</span>' : '<span class="text-[10px] bg-gray-50 text-gray-600 px-2 py-0.5 rounded font-medium border border-gray-200">🎓 MBA</span>'}
                    <span class="text-[10px] bg-blue-50 text-blue-700 px-2 py-0.5 rounded font-bold border border-blue-100">👤 ${item.accountId || 'default'}</span>
                </div>
                <div class="text-[11px] text-gray-500 flex justify-between items-center">
                    <span>${item.scheduledTime ? 'Scheduled: ' + new Date(item.scheduledTime).toLocaleTimeString([], {hour: '2-digit', minute:'2-digit'}) : 'Added: ' + new Date(item.addedAt).toLocaleString()}</span>
                    ${item.maxMs ? `<span class="bg-gray-100 px-2 py-0.5 rounded text-gray-600">⏳ ${(item.maxMs/60000).toFixed(0)}m limit</span>` : ''}
                </div>
                <div id="elapsed-${item.id}" class="text-xs font-bold text-red-600 mt-2 empty:hidden"></div>
                ${solmatesAlertHtml}

                ${(item.status === 'RECORDING' || item.status === 'WAITING_IN_LOBBY' || item.status === 'IN_LOBBY' || item.status === 'ADMITTED_PREPARING_UI' || item.status === 'WAITING_FOR_SCHEDULED_TIME' || item.status === 'STARTING_BROWSER' || item.status === 'OPENING_RECORDING') ? `
                    <div class="mt-3 p-2.5 bg-red-50/80 border border-red-200 rounded-xl flex items-center justify-between gap-3 shadow-xs">
                        <div class="flex items-center gap-2 min-w-0">
                            <span class="relative flex h-2.5 w-2.5 shrink-0">
                                <span class="animate-ping absolute inline-flex h-full w-full rounded-full bg-red-400 opacity-75"></span>
                                <span class="relative inline-flex rounded-full h-2.5 w-2.5 bg-red-500"></span>
                            </span>
                            <div class="flex flex-col">
                                <span class="text-xs font-bold text-red-900 leading-tight">Meeting Active</span>
                                <span class="text-[10px] text-red-600">Bot is currently inside class</span>
                            </div>
                        </div>
                        <button class="leave-btn bg-red-600 hover:bg-red-700 active:scale-95 text-white font-bold px-3 py-1.5 rounded-lg text-xs shadow-sm transition-all flex items-center gap-1.5 cursor-pointer shrink-0 border border-red-700" data-id="${item.id}" title="Leave Class now, save video and upload to Solmates" aria-label="Leave Class">
                            🚪 Leave
                        </button>
                    </div>
                ` : ''}
                ${item.status === 'LEAVING_CLASS' ? `
                    <div class="mt-3 p-2.5 bg-amber-50 border border-amber-200 rounded-xl flex items-center gap-2 text-amber-800 text-xs font-bold">
                        <span class="animate-spin inline-block">⏳</span>
                        <span>Leaving class, saving video & uploading...</span>
                    </div>
                ` : ''}

                ${((item.status === 'RECORDING' || item.status === 'WAITING_IN_LOBBY' || item.status === 'IN_LOBBY') && item.live_frame) ? `
                <div class="mt-3 relative">
                    <span class="absolute top-2 left-2 ${item.status === 'RECORDING' ? 'bg-red-600' : 'bg-amber-600'} text-white text-[10px] font-bold px-2 py-0.5 rounded flex items-center gap-1 shadow">
                        <span class="w-1.5 h-1.5 bg-white rounded-full animate-pulse"></span> ${item.status === 'RECORDING' ? 'LIVE PREVIEW' : 'LOBBY PREVIEW'}
                    </span>
                    <img src="${item.live_frame}" class="w-full rounded-lg border border-gray-200 shadow-sm object-cover aspect-video" alt="Live Preview">
                </div>
                ` : ''}
                ${linkHtml}
            </li>
        `;
        queueList.innerHTML += html;
    });
    
    if (!hasItems) {
        queueList.innerHTML = '<div class="text-center text-gray-400 py-8 text-sm">Queue is empty. Add a link above.</div>';
    }
});

// Update elapsed time every second for recording items
setInterval(() => {
    queueItemsData.forEach(item => {
        const elapsedEl = document.getElementById(`elapsed-${item.id}`);
        if (elapsedEl && item.status === 'RECORDING' && item.updatedAt) {
            const diff = Date.now() - item.updatedAt;
            const hours = Math.floor(diff / 3600000);
            const mins = Math.floor((diff % 3600000) / 60000).toString().padStart(2, '0');
            const secs = Math.floor((diff % 60000) / 1000).toString().padStart(2, '0');
            elapsedEl.textContent = `⏱️ Elapsed: ${hours > 0 ? hours + ':' : ''}${mins}:${secs}`;
        } else if (elapsedEl) {
            elapsedEl.textContent = '';
        }
    });
}, 1000);

// Start Login Process
startLoginBtn.addEventListener('click', async () => {
    const target = (document.getElementById('ms-account-key')?.value || 'teams_creds').trim();
    const email = msEmail.value.trim();
    const password = msPassword.value;
    
    if(!email || !password) return alert("Enter both email and password!");
    
    mfaSection.classList.remove('hidden');
    mfaScreenshot.classList.add('hidden');
    mfaStatusText.textContent = "Sending credentials securely...";
    mfaStatusText.className = "text-sm font-bold text-blue-600 mb-3 animate-pulse";
    
    // Save creds
    await set(ref(db, 'config/' + target), { email, password });
    await set(ref(db, 'state/login_target'), target);
    
    // Trigger Bot state
    await set(ref(db, 'state/login_status'), "REQUESTED");
    
    mfaStatusText.textContent = "Waiting for bot to login..."; triggerGhBtn.click();
});



let connectedAccountsCount = 0;

function renderTeamsStatusBadge(loginStatus) {
    if (!teamsStatus) return;
    if (loginStatus === "IN_PROGRESS" || loginStatus === "REQUESTED") {
        teamsStatus.innerHTML = "Teams: <span class='text-blue-600'>⏳ Logging in...</span>";
        teamsStatus.className = "px-3 py-1 rounded-full text-xs font-bold bg-blue-50 border border-blue-200 text-blue-700";
    } else if (connectedAccountsCount > 0 || loginStatus === "SUCCESS") {
        const countLabel = connectedAccountsCount > 0 ? ` (${connectedAccountsCount} acc)` : '';
        teamsStatus.innerHTML = `Teams: <span class='text-green-600'>🟢 Connected${countLabel}</span>`;
        teamsStatus.className = "px-3 py-1 rounded-full text-xs font-bold bg-green-50 border border-green-200 text-green-700";
    } else {
        teamsStatus.innerHTML = "Teams: ❌ Expired";
        teamsStatus.className = "px-3 py-1 rounded-full text-xs font-semibold bg-gray-100 text-gray-600 border border-gray-200";
    }
}

let latestLoginStatus = null;

// Listen to MFA / Login Status
onValue(ref(db, 'state'), (snapshot) => {
    const state = snapshot.val();
    if(!state) return;
    latestLoginStatus = state.login_status || null;
    renderTeamsStatusBadge(latestLoginStatus);
    
    if (state.login_status === "SUCCESS") {
        if(loginModal.classList.contains('active')) {
            mfaStatusText.textContent = "✅ Login Successful! Cookies saved.";
            mfaStatusText.className = "text-sm font-bold text-green-600 mb-3";
            setTimeout(() => {
                loginModal.classList.remove('active');
            }, 2000);
        }
    } else if (state.login_status === "WAITING_FOR_MFA") {
        mfaStatusText.textContent = "Approve this request on your phone!";
        mfaStatusText.className = "text-sm font-bold text-red-600 mb-3";
    } else if (state.login_status === "FAILED") {
        mfaStatusText.textContent = "Login Failed. See screenshot below.";
        mfaStatusText.className = "text-sm font-bold text-red-600 mb-3";
    }
    
    if (state.mfa_screenshot && (state.login_status === "WAITING_FOR_MFA" || state.login_status === "FAILED")) {
        mfaScreenshot.src = state.mfa_screenshot;
        mfaScreenshot.classList.remove('hidden');
    }
});

// GitHub Trigger Logic
const triggerGhBtn = document.getElementById('trigger-gh-btn');
const ghModal = document.getElementById('gh-modal');
const closeGhModalBtn = document.getElementById('close-gh-modal-btn');
const saveGhBtn = document.getElementById('save-gh-btn');
const clearGhBtn = document.getElementById('clear-gh-btn');
const ghTokenInput = document.getElementById('gh-token-input');
const ghStatusText = document.getElementById('gh-status-text');

function getGhToken() {
    return localStorage.getItem('teams_gh_pat');
}

triggerGhBtn.addEventListener('click', () => {
    const token = getGhToken();
    if (!token) {
        ghModal.classList.add('active');
        clearGhBtn.classList.add('hidden');
    } else {
        triggerGitHubAction(token);
    }
});

closeGhModalBtn.addEventListener('click', () => {
    ghModal.classList.remove('active');
    ghStatusText.textContent = '';
});

saveGhBtn.addEventListener('click', () => {
    const token = ghTokenInput.value.trim();
    if (!token) {
        ghStatusText.textContent = "Please enter a valid token.";
        ghStatusText.className = "text-sm font-bold text-red-600 mt-4 text-center";
        return;
    }
    localStorage.setItem('teams_gh_pat', token);
    ghStatusText.textContent = "Token saved! Starting bot...";
    ghStatusText.className = "text-sm font-bold text-green-600 mt-4 text-center";
    triggerGitHubAction(token);
});

clearGhBtn.addEventListener('click', () => {
    localStorage.removeItem('teams_gh_pat');
    ghTokenInput.value = '';
    clearGhBtn.classList.add('hidden');
    ghStatusText.textContent = "Token deleted from this phone.";
    ghStatusText.className = "text-sm font-bold text-amber-500 mt-4 text-center";
});

// Optionally let them open modal even if token exists by long-pressing
let pressTimer;
triggerGhBtn.addEventListener('touchstart', () => {
    pressTimer = window.setTimeout(() => {
        ghTokenInput.value = getGhToken() || '';
        if(getGhToken()) clearGhBtn.classList.remove('hidden');
        ghModal.classList.add('active');
    }, 1000);
});
triggerGhBtn.addEventListener('touchend', () => clearTimeout(pressTimer));

async function triggerGitHubAction(token) {
    const originalText = triggerGhBtn.innerHTML;
    triggerGhBtn.innerHTML = "⏳ Starting...";
    triggerGhBtn.disabled = true;
    
    try {
        const response = await fetch('https://api.github.com/repos/onessingh/teams-bot/actions/workflows/class-bot.yml/dispatches', {
            method: 'POST',
            headers: {
                'Accept': 'application/vnd.github+json',
                'Authorization': `Bearer ${token}`,
                'X-GitHub-Api-Version': '2022-11-28'
            },
            body: JSON.stringify({ ref: 'main' })
        });

        if (response.ok) {
            triggerGhBtn.innerHTML = "✅ Bot Started!";
            triggerGhBtn.classList.replace('bg-indigo-600', 'bg-green-600');
            setTimeout(() => {
                ghModal.classList.remove('active');
            }, 1000);
        } else {
            const errData = await response.json();
            throw new Error(errData.message || 'Unknown error');
        }
    } catch (error) {
        if (error.message.includes('Bad credentials')) {
            alert("Token is invalid or expired. Please enter a new one.");
            localStorage.removeItem('teams_gh_pat');
            ghModal.classList.add('active');
        } else {
            alert("Failed to start bot: " + error.message);
        }
        triggerGhBtn.innerHTML = originalText;
    } finally {
        setTimeout(() => {
            triggerGhBtn.innerHTML = originalText;
            triggerGhBtn.classList.replace('bg-green-600', 'bg-indigo-600');
            triggerGhBtn.disabled = false;
        }, 3000);
    }
}





// UI TABS LOGIC
const tabVod = document.getElementById('tab-vod');
const tabLive = document.getElementById('tab-live');
const vodSection = document.getElementById('vod-section');
const liveSection = document.getElementById('live-section');

tabVod.addEventListener('click', () => {
    tabVod.className = "w-1/2 py-3 text-sm font-bold border-b-2 border-blue-600 text-blue-600 transition-colors";
    tabLive.className = "w-1/2 py-3 text-sm font-bold border-b-2 border-transparent text-gray-500 hover:text-gray-700 transition-colors";
    vodSection.classList.remove('hidden');
    liveSection.classList.add('hidden');
});

tabLive.addEventListener('click', () => {
    tabLive.className = "w-1/2 py-3 text-sm font-bold border-b-2 border-red-600 text-red-600 transition-colors";
    tabVod.className = "w-1/2 py-3 text-sm font-bold border-b-2 border-transparent text-gray-500 hover:text-gray-700 transition-colors";
    liveSection.classList.remove('hidden');
    vodSection.classList.add('hidden');
});

// LIVE QUEUE LOGIC
const liveLinkInput = document.getElementById('live-link');
const liveAddBtn = document.getElementById('live-add-btn');
const liveAccountSelect = document.getElementById('live-account');
const liveQueueList = document.getElementById('live-queue-list');
const liveTriggerBtn = document.getElementById('live-trigger-gh-btn');

async function triggerLiveBotDispatch(token, count = 1) {
    let successCount = 0;
    for (let i = 0; i < count; i++) {
        try {
            const res = await fetch('https://api.github.com/repos/onessingh/teams-bot/actions/workflows/live-bot.yml/dispatches', {
                method: 'POST',
                headers: {
                    'Accept': 'application/vnd.github+json',
                    'Authorization': `Bearer ${token}`,
                    'X-GitHub-Api-Version': '2022-11-28'
                },
                body: JSON.stringify({ ref: 'main' })
            });
            if (res.ok || res.status === 204) successCount++;
        } catch(e) {}
        if (i < count - 1) await new Promise(r => setTimeout(r, 600));
    }
    return successCount;
}

liveAddBtn.addEventListener('click', async () => {
    const url = liveLinkInput.value.trim();
    if (!url || (!url.startsWith('http://') && !url.startsWith('https://'))) {
        return alert('Please paste a valid Teams Live Meeting link starting with https://!');
    }
    
    const timeStr = document.getElementById('live-schedule-time')?.value;
    let scheduledTime = 0;
    if (timeStr) scheduledTime = new Date(timeStr).getTime();
    
    liveAddBtn.disabled = true;
    liveAddBtn.innerText = 'Adding...';
    
    try {
        const course = document.getElementById('live-course')?.value || 'general';
        const category = course === 'healthcare' ? 'hc-recorded-class' : 'recorded-class';
        const subject = document.getElementById('live-subject')?.value || '';
        const semester = document.getElementById('live-semester')?.value || '';
        
        const coursePrefix = course === 'healthcare' ? 'MBA-HC ' : '';
        const titleStr = (semester && subject) 
            ? `${coursePrefix}Sem-${semester}: ${subject}` 
            : (subject || (semester ? `${coursePrefix}Sem-${semester}` : '') || ('Live Class: ' + new Date().toLocaleString()));

        await push(ref(db, 'live_queue'), {
            url: url,
            course: course,
            category: category,
            subject: subject,
            semester: semester,
            title: titleStr,
            status: 'WAITING',
            addedAt: Date.now(),
            scheduledTime: scheduledTime,
            accountId: liveAccountSelect.value
        });
        liveLinkInput.value = '';
        
        const token = localStorage.getItem('teams_gh_pat');
        if (token) {
            triggerLiveBotDispatch(token, 1);
        }
        
    } catch (e) {
        alert('Error: ' + e.message);
    }
    
    liveAddBtn.disabled = false;
    liveAddBtn.innerText = 'Add Live Class';
});

// Listen to Live Queue
let liveQueueItemsData = [];
onValue(ref(db, 'live_queue'), (snapshot) => {
    liveQueueList.innerHTML = '';
    liveQueueItemsData = [];
    let hasItems = false;
    
    snapshot.forEach((childSnapshot) => {
        hasItems = true;
        const item = childSnapshot.val();
        item.id = childSnapshot.key;
        liveQueueItemsData.push(item); window.liveQueueItemsData = liveQueueItemsData;
        
        let linkHtml = '';
        if (item.run_url) { linkHtml += `<a href="${item.run_url}" target="_blank" class="mt-2 inline-flex items-center text-xs font-bold text-gray-700 hover:text-gray-900 bg-gray-100 hover:bg-gray-200 px-3 py-1.5 rounded-md transition-colors mr-2">📦 Download Backup</a>`; }
        if (item.youtube_url) {
            linkHtml += `<a href="${item.youtube_url}" target="_blank" class="mt-2 inline-flex items-center gap-1.5 text-xs font-bold text-indigo-700 hover:text-indigo-800 bg-indigo-50 hover:bg-indigo-100 px-3 py-1.5 rounded-lg border border-indigo-200 transition-colors">▶️ Watch on Solmates</a>`;
        }
        if ((item.status === 'FAILED' || item.error) && !item.youtube_url) {
            linkHtml += `<button onclick="retryLiveUpload('${item.id}')" class="mt-2 inline-flex items-center text-xs font-bold text-amber-700 hover:text-amber-800 bg-amber-50 hover:bg-amber-100 px-3 py-1.5 rounded-md transition-colors mr-2 cursor-pointer">🔄 Retry YouTube Upload</button>`;
        }
        
        const solmatesState = getSolmatesStatus(item);
        if (solmatesState.isFailed && item.youtube_url) {
            linkHtml += `<button onclick="retrySolmates('${item.id}', 'live_queue')" class="mt-2 inline-flex items-center gap-1.5 text-xs font-bold text-amber-800 hover:text-amber-900 bg-amber-100 hover:bg-amber-200 px-3 py-1.5 rounded-lg border border-amber-300 transition-colors mr-2 cursor-pointer shadow-xs">🔄 Retry Solmates Upload</button>`;
        }

        let solmatesBadgeHtml = '';
        let solmatesAlertHtml = '';
        if (solmatesState.isFailed) {
            solmatesBadgeHtml = `<span class="px-2 py-0.5 rounded text-[10px] font-black uppercase tracking-wider bg-amber-100 text-amber-800 border border-amber-300 flex items-center gap-1 shrink-0" title="${escapeHtml(solmatesState.error)}">⚠️ Solmates: Not Uploaded</span>`;
            solmatesAlertHtml = `
                <div class="mt-2.5 p-2.5 bg-amber-50 border border-amber-200 rounded-lg text-amber-900 text-xs flex items-start gap-2 shadow-xs">
                    <span class="text-amber-600 text-base leading-none shrink-0 mt-0.5">⚠️</span>
                    <div class="flex-1 min-w-0">
                        <div class="font-bold flex items-center justify-between">
                            <span>Solmates Website: Not Uploaded</span>
                        </div>
                        <div class="text-[11px] text-amber-800 mt-0.5 break-words">
                            ${solmatesState.error ? `Error: ${escapeHtml(solmatesState.error)}` : 'YouTube upload succeeded, but class could not be added to Solmates website.'}
                        </div>
                    </div>
                </div>
            `;
        } else if (solmatesState.isSuccess) {
            solmatesBadgeHtml = `<span class="px-2 py-0.5 rounded text-[10px] font-bold bg-emerald-50 text-emerald-700 border border-emerald-200 flex items-center gap-1 shrink-0" title="${escapeHtml(solmatesState.title || 'Uploaded to Solmates')}">🌐 Solmates: Uploaded</span>`;
        }
        
        let statusText = item.status || 'WAITING';
        if (item.error) {
            linkHtml += `<div class="mt-2 text-[10px] text-red-500 font-medium bg-red-50 p-2 rounded border border-red-100">${item.error}</div>`;
        }
        if (item.status === 'UPLOADING') {
            statusText = `UPLOADING (${item.upload_progress || 0}%)`;
        }
        
        let statusColor = "bg-gray-100 text-gray-600";
        let friendlyStatus = String(statusText).replace(/_/g, ' ');
          if (item.status === 'WAITING') statusColor = "bg-yellow-100 text-yellow-700";
          if (item.status === 'STARTING_BROWSER' || item.status === 'OPENING_RECORDING') statusColor = "bg-purple-100 text-purple-700";
          if (item.status === 'WAITING_FOR_SCHEDULED_TIME') { statusColor = "bg-blue-100 text-blue-700 animate-pulse"; friendlyStatus = "JOINED EARLY - WAITING"; }
          if (item.status === 'WAITING_IN_LOBBY') { statusColor = "bg-orange-100 text-orange-700 animate-pulse"; friendlyStatus = "WAITING IN LOBBY"; }
          if (item.status === 'ADMITTED_PREPARING_UI') { statusColor = "bg-indigo-100 text-indigo-700"; friendlyStatus = "ADMITTED - PREPARING UI"; }
          if (item.status === 'RECORDING') statusColor = "bg-red-100 text-red-700 animate-pulse";
          if (item.status === 'WAITING_FOR_UPLOAD_SLOT') { statusColor = "bg-amber-100 text-amber-700 animate-pulse"; friendlyStatus = "WAITING FOR UPLOAD SLOT"; }
          if (item.status === 'UPLOADING') { statusColor = "bg-pink-100 text-pink-700 animate-pulse"; friendlyStatus = "UPLOADING TO YOUTUBE " + (item.upload_progress || 0) + "%"; }
          if (item.status === 'LEAVING_CLASS') { statusColor = "bg-amber-100 text-amber-700 animate-pulse"; friendlyStatus = "LEAVING CLASS..."; }
          if (item.status === 'COMPLETED') statusColor = "bg-green-100 text-green-700";
          if (item.status === 'FAILED' || item.status === 'TEAMS_LOGIN_REQUIRED') statusColor = "bg-red-100 text-red-700";
          statusText = friendlyStatus;
        
        const html = `
            <li class="queue-item bg-white p-4 border border-gray-100 rounded-xl shadow-sm relative group">
                <div class="flex items-start justify-between gap-3 mb-2">
                    <div class="flex-1 min-w-0">
                        <span class="font-bold text-sm text-gray-800 block truncate" title="${item.title}">${item.title}</span>
                    </div>
                    <button class="live-delete-btn text-gray-400 hover:text-red-600 hover:bg-red-50 p-1.5 rounded-lg border border-transparent hover:border-red-200 transition-all shrink-0 cursor-pointer flex items-center justify-center" data-id="${item.id}" title="Delete class">
                        <svg class="w-4 h-4 pointer-events-none" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                            <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
                        </svg>
                    </button>
                </div>
                <div class="mb-2 flex items-center gap-2 flex-wrap">
                    <span class="px-2 py-0.5 rounded text-[10px] font-black uppercase tracking-wider ${statusColor} shrink-0">${statusText}</span>
                    ${solmatesBadgeHtml}
                    ${(item.course === 'healthcare' || item.category === 'hc-recorded-class' || (item.title && item.title.includes('MBA-HC'))) ? '<span class="text-[10px] bg-emerald-50 text-emerald-700 px-2 py-0.5 rounded font-bold border border-emerald-200">🏥 MBA-HC</span>' : '<span class="text-[10px] bg-gray-50 text-gray-600 px-2 py-0.5 rounded font-medium border border-gray-200">🎓 MBA</span>'}
                    <span class="text-[10px] bg-red-50 text-red-700 px-2 py-0.5 rounded font-bold border border-red-100">👤 ${item.accountId || 'default'}</span>
                </div>
                <div class="text-[11px] text-gray-500 flex justify-between items-center">
                    <span>${item.scheduledTime ? 'Scheduled: ' + new Date(item.scheduledTime).toLocaleTimeString([], {hour: '2-digit', minute:'2-digit'}) : 'Added: ' + new Date(item.addedAt).toLocaleString()}</span>
                </div>
                <div id="live-elapsed-${item.id}" class="text-xs font-bold text-red-600 mt-2 empty:hidden"></div>
                ${solmatesAlertHtml}

                ${(item.status === 'RECORDING' || item.status === 'WAITING_IN_LOBBY' || item.status === 'IN_LOBBY' || item.status === 'ADMITTED_PREPARING_UI' || item.status === 'WAITING_FOR_SCHEDULED_TIME' || item.status === 'STARTING_BROWSER' || item.status === 'OPENING_RECORDING') ? `
                    <div class="mt-3 p-2.5 bg-red-50/80 border border-red-200 rounded-xl flex items-center justify-between gap-3 shadow-xs">
                        <div class="flex items-center gap-2 min-w-0">
                            <span class="relative flex h-2.5 w-2.5 shrink-0">
                                <span class="animate-ping absolute inline-flex h-full w-full rounded-full bg-red-400 opacity-75"></span>
                                <span class="relative inline-flex rounded-full h-2.5 w-2.5 bg-red-500"></span>
                            </span>
                            <div class="flex flex-col">
                                <span class="text-xs font-bold text-red-900 leading-tight">Meeting Active</span>
                                <span class="text-[10px] text-red-600">Bot is currently inside class</span>
                            </div>
                        </div>
                        <button class="live-leave-btn bg-red-600 hover:bg-red-700 active:scale-95 text-white font-bold px-3 py-1.5 rounded-lg text-xs shadow-sm transition-all flex items-center gap-1.5 cursor-pointer shrink-0 border border-red-700" data-id="${item.id}" title="Leave Class now, save video and upload to Solmates" aria-label="Leave Class">
                            🚪 Leave
                        </button>
                    </div>
                ` : ''}
                ${item.status === 'LEAVING_CLASS' ? `
                    <div class="mt-3 p-2.5 bg-amber-50 border border-amber-200 rounded-xl flex items-center gap-2 text-amber-800 text-xs font-bold">
                        <span class="animate-spin inline-block">⏳</span>
                        <span>Leaving class, saving video & uploading to YouTube/Solmates...</span>
                    </div>
                ` : ''}

                ${((item.status === 'RECORDING' || item.status === 'WAITING_IN_LOBBY' || item.status === 'IN_LOBBY') && item.live_frame) ? `
                <div class="mt-3 relative">
                    <span class="absolute top-2 left-2 ${item.status === 'RECORDING' ? 'bg-red-600' : 'bg-amber-600'} text-white text-[10px] font-bold px-2 py-0.5 rounded flex items-center gap-1 shadow">
                        <span class="w-1.5 h-1.5 bg-white rounded-full animate-pulse"></span> ${item.status === 'RECORDING' ? 'LIVE PREVIEW' : 'LOBBY PREVIEW'}
                    </span>
                    <img src="${item.live_frame}" class="w-full rounded-lg border border-gray-200 shadow-sm object-cover aspect-video" alt="Live Preview">
                </div>
                ` : ''}
                ${linkHtml}
            </li>
        `;
        liveQueueList.innerHTML += html;
    });
    
    if (!hasItems) {
        liveQueueList.innerHTML = '<div class="text-center text-gray-400 py-8 text-sm">No live classes scheduled.</div>';
    }
    
    document.querySelectorAll('.live-leave-btn').forEach(btn => {
        btn.addEventListener('click', async (e) => {
            const btnEl = e.currentTarget;
            const id = btnEl.getAttribute('data-id');
            if (confirm('Are you sure you want the bot to leave this class now?\n\nThe bot will hang up gracefully, save the recorded video, and upload it automatically to YouTube/Solmates.')) {
                btnEl.disabled = true;
                btnEl.textContent = 'Leaving...';
                btnEl.className = 'text-white font-bold bg-gray-500 px-2.5 py-1 rounded-lg text-[10px] uppercase tracking-wider cursor-not-allowed';
                await update(ref(db, 'live_queue/' + id), {
                    manual_leave: true,
                    status: 'LEAVING_CLASS'
                });
            }
        });
    });

    document.querySelectorAll('.live-delete-btn').forEach(btn => {
        btn.addEventListener('click', async (e) => {
            const id = e.target.getAttribute('data-id');
            if (confirm('Delete this live class from queue?')) {
                await remove(ref(db, 'live_queue/' + id));
            }
        });
    });
});

liveTriggerBtn.addEventListener('click', async () => {
    const token = localStorage.getItem('teams_gh_pat');
    if (!token) {
        const ghModal = document.getElementById('gh-token-modal');
        const clearGhBtn = document.getElementById('clear-gh-btn');
        if(ghModal) ghModal.classList.add('active');
        if(clearGhBtn) clearGhBtn.classList.add('hidden');
        return;
    }

    const originalText = liveTriggerBtn.innerHTML;
    const waitingCount = Math.max(1, (liveQueueItemsData || []).filter(i => i && i.status === 'WAITING').length);
    liveTriggerBtn.innerHTML = `Starting ${waitingCount} Runner(s)...`;
    liveTriggerBtn.disabled = true;
    
    try {
        const launched = await triggerLiveBotDispatch(token, waitingCount);
        if (launched > 0) {
            liveTriggerBtn.innerHTML = `Started ${launched} Bot(s)!`;
            setTimeout(() => { liveTriggerBtn.innerHTML = originalText; liveTriggerBtn.disabled = false; }, 5000);
        } else {
            alert('Failed to start Live Bot Server.');
            liveTriggerBtn.innerHTML = originalText;
            liveTriggerBtn.disabled = false;
        }
    } catch (e) {
        alert('Error starting Live Server: ' + e.message);
        liveTriggerBtn.innerHTML = originalText;
        liveTriggerBtn.disabled = false;
    }
});

// Also update live elapsed time
setInterval(() => {
    liveQueueItemsData.forEach(item => {
        const elapsedEl = document.getElementById(`live-elapsed-${item.id}`);
        if (elapsedEl && item.status === 'RECORDING' && item.updatedAt) {
            const diff = Date.now() - item.updatedAt;
            const hours = Math.floor(diff / 3600000);
            const minutes = Math.floor((diff % 3600000) / 60000);
            const seconds = Math.floor((diff % 60000) / 1000);
            elapsedEl.innerText = `Recording: ${hours.toString().padStart(2, '0')}:${minutes.toString().padStart(2, '0')}:${seconds.toString().padStart(2, '0')}`;
        }
    });
}, 1000);


// Populate Live Accounts Dropdown & Saved Accounts List
onValue(ref(db, 'config'), (snap) => {
    const config = snap.val();
    const sel = document.getElementById('live-account');
    const recSel = document.getElementById('recorded-account');
    const savedList = document.getElementById('saved-accounts-list');
    
    if (config) {
        let optionsHtml = '';
        let savedHtml = '';
        let activeAccCount = 0;
        Object.keys(config).forEach(k => {
            if (config[k] && config[k].email) {
                const hasCookies = Array.isArray(config[k].cookies) && config[k].cookies.length > 0;
                if (hasCookies) activeAccCount++;
                const sessionPill = hasCookies
                    ? `<span class="text-[10px] font-bold text-emerald-700 bg-emerald-50 border border-emerald-200 px-1.5 py-0.5 rounded">🟢 Ready</span>`
                    : `<span class="text-[10px] font-bold text-amber-700 bg-amber-50 border border-amber-200 px-1.5 py-0.5 rounded">⚠️ Needs Login</span>`;
                optionsHtml += `<option value="${k}">${k} (${config[k].email})</option>`;
                savedHtml += `
                    <div class="acc-card flex items-center justify-between bg-gray-50 hover:bg-gray-100 p-2 rounded-lg border border-gray-200 cursor-pointer transition-colors" data-key="${k}" data-email="${config[k].email || ''}" data-pwd="${config[k].password || ''}">
                        <div class="truncate pr-2">
                            <div class="flex items-center gap-1.5">
                                <span class="font-bold text-gray-800">${k}</span>
                                ${sessionPill}
                            </div>
                            <div class="text-[11px] text-gray-500 truncate">${config[k].email}</div>
                        </div>
                        <button class="delete-acc-btn bg-red-50 hover:bg-red-100 text-red-600 px-2.5 py-1 rounded text-[10px] font-bold border border-red-200 transition-colors shrink-0 flex items-center gap-1" data-key="${k}">
                            🗑️ Remove
                        </button>
                    </div>
                `;
            }
        });
        connectedAccountsCount = activeAccCount;
        renderTeamsStatusBadge(latestLoginStatus);

        if (optionsHtml === '') {
            optionsHtml = '<option value="teams_creds">Default Account</option>';
            savedHtml = '<div class="text-gray-400 italic">No saved accounts found.</div>';
        }
        
        if (sel) sel.innerHTML = optionsHtml;
        if (recSel) recSel.innerHTML = optionsHtml;
        if (savedList) {
            savedList.innerHTML = savedHtml;
            savedList.querySelectorAll('.acc-card').forEach(card => {
                card.addEventListener('click', (e) => {
                    if (e.target.closest('.delete-acc-btn')) return;
                    const key = card.getAttribute('data-key');
                    const email = card.getAttribute('data-email');
                    const pwd = card.getAttribute('data-pwd');
                    const accKeyInput = document.getElementById('ms-account-key');
                    if (accKeyInput) accKeyInput.value = key;
                    if (msEmail) msEmail.value = email;
                    if (msPassword) msPassword.value = pwd;
                });
            });
            savedList.querySelectorAll('.delete-acc-btn').forEach(btn => {
                btn.addEventListener('click', async (e) => {
                    e.stopPropagation();
                    const accKey = e.target.closest('.delete-acc-btn').getAttribute('data-key');
                    if (confirm(`Are you sure you want to delete saved account '${accKey}'?`)) {
                        await remove(ref(db, 'config/' + accKey));
                    }
                });
            });
        }
    }
});

async function updateGitHubLiveCron() {
    try {
        const snap = await get(ref(db, 'live_queue'));
        const queue = snap.val() || {};
        const crons = [];
        Object.values(queue).forEach(item => {
            if (item.status === 'WAITING' && item.scheduledTime) {
                const d = new Date(item.scheduledTime - 10 * 60 * 1000);
                const cronStr = `${d.getUTCMinutes()} ${d.getUTCHours()} ${d.getUTCDate()} ${d.getUTCMonth() + 1} *`;
                if (!crons.includes(cronStr)) crons.push(cronStr);
            }
        });
        
        if (crons.length === 0) return;
        
        let cronYaml = crons.map(c => `    - cron: '${c}'`).join('\n');
        
        const yamlContent = `name: Live Schedule Runner\n\non:\n  schedule:\n${cronYaml}\n\njobs:\n  process-live:\n    runs-on: ubuntu-latest\n    steps:\n      - name: Trigger Dispatch\n        uses: peter-evans/repository-dispatch@v3\n        with:\n          token: \${{ secrets.GITHUB_TOKEN }}\n          event-type: start-live-processing\n`;

        const url = 'https://api.github.com/repos/onessingh/teams-bot/contents/.github/workflows/live-bot.yml';
        const headers = { 'Authorization': 'token ' + GITHUB_TOKEN, 'Accept': 'application/vnd.github.v3+json' };
        
        let sha = null;
        let content = '';
        try {
            const getRes = await fetch(url, { headers });
            if (getRes.ok) {
                const data = await getRes.json();
                sha = data.sha;
                content = atob(data.content);
            }
        } catch(e) {}
        
        if (!content) return;
        
        // Remove existing schedule block if any
        content = content.replace(/\\n\\s*schedule:\\n(\\s*- cron: .*\\n)+/, '');
        
        // Inject new schedule block
        const scheduleBlock = `\n  schedule:\n${cronYaml}`;
        content = content.replace('on:\n', 'on:' + scheduleBlock + '\n');
        
        const body = {
            message: 'Update dynamic live schedule',
            content: btoa(content),
            sha: sha
        };
        
        await fetch(url, { method: 'PUT', headers, body: JSON.stringify(body) });
        console.log('GitHub Cron updated with', crons.length, 'schedules.');
    } catch(e) {
        console.error('Failed to update GH cron', e);
    }
}



// SUBJECT MAPPING LOGIC
const generalSubjectsData = {
    "1": [
        "Organisational Behavior", "Data Analysis and Decision Tools", "Managerial Economics", 
        "Accounting for Managers", "Marketing Management", "Human Resource Management", 
        "Business Communication", "Information Technology Management"
    ],
    "2": [
        "Organisation Effectiveness and Change", "Decision Modelling and Optimisation", 
        "Economic Environment of Business", "Corporate Finance", "Management Accounting", 
        "Production and Operations Management", "Marketing Research", "Management of Information Systems"
    ],
    "3": [
        "Core: Business Ethics and Sustainability", "Core: Strategic Analysis", "Core: Entrepreneurship, Creativity and Innovation",
        "Finance: Security Analysis and Portfolio Management", "Finance: International Financial Management", "Finance: Financial Derivatives", 
        "Finance: Financial Markets and Institutions", "Finance: Mergers and Corporate Restructuring",
        "Marketing: Consumer Behavior", "Marketing: Advertising Management", "Marketing: Services Marketing", "Marketing: Brand Management", "Marketing: Digital Marketing",
        "OB & HRM: Performance Management and Training Intervention", "OB & HRM: Compensation and Rewards Management", 
        "OB & HRM: Human Resource Development: Strategies and Systems", "OB & HRM: Cross Cultural and Global Management", "OB & HRM: Leadership, Power and Politics"
    ],
    "4": [
        "Core: Legal Environment of Business", "Core: Strategic Management", "Core: Global Business Management",
        "Finance: Quantitative Analysis of Financial Decisions", "Finance: Merchant Banking and Financial Services", "Finance: Financial Risk Management", 
        "Finance: Fixed Income Securities", "Finance: Financial Reporting",
        "Marketing: Competitive Marketing", "Marketing: Business Marketing", "Marketing: Sales Force Management", "Marketing: Marketing Analytics", "Marketing: Rural Marketing",
        "OB & HRM: Human Resource Metrics and Analytics", "OB & HRM: Managing Interpersonal and Group Processes", "OB & HRM: Counseling Skills for Managers", 
        "OB & HRM: Management of Industrial Relations", "OB & HRM: Negotiation and Influence Skills",
        "Operations: Operations Strategy", "Operations: Technology, Innovation and New Product Management", "Operations: System Optimization and Management Science", 
        "Operations: Supply Chain Analytics", "Operations: Supply Chain Management",
        "Strategy: Strategic Capability Building and Innovation", "Strategy: Strategic Management in Social Enterprises", "Strategy: International Business Strategy", 
        "Strategy: Strategic Management of Startups", "Strategy: Strategic Innovation in Health Care and Education",
        "Additional: Artificial Intelligence and Deep Learning", "Additional: Predictive Analytics and Big Data"
    ]
};

const healthcareSubjectsData = {
    "1": [
        "Organizational Behavior",
        "Quantitative Methods in Healthcare",
        "Health Economics",
        "Accounting for Health Sector Manager",
        "Marketing Management in Healthcare",
        "Financial Management for Healthcare Managers",
        "IT in Healthcare Management"
    ],
    "2": [
        "Human Resource Management in Healthcare",
        "Operations Management in Healthcare",
        "Project Management in Healthcare",
        "Hospital Planning",
        "Health Systems Research",
        "Health Communication: Skills and Processes",
        "Analytics for Healthcare Management"
    ],
    "3": [
        "Healthcare Ethics, Governance and Society",
        "Strategic Analysis in Healthcare",
        "Hospital Operations and Control",
        "Total Quality Management and Accreditation for Healthcare",
        "Management of Hospital Support Services",
        "Supply Chain Management in Healthcare",
        "Public Health Management"
    ],
    "4": [
        "Innovations in Healthcare",
        "Regulation and Laws in Health Sector",
        "Healthcare Entrepreneurship and Innovation",
        "International Health Systems",
        "Healthcare Financing and Insurance",
        "Strategic Management in Healthcare",
        "Contemporary Issues in Healthcare: Seminar Paper"
    ]
};

// Backwards compatibility alias
const subjectsData = generalSubjectsData;

function populateSubjects(courseId, semId, subjId) {
    const courseSelect = document.getElementById(courseId);
    const semSelect = document.getElementById(semId);
    const subjSelect = document.getElementById(subjId);
    if (!semSelect || !subjSelect) return;
    
    function updateOptions() {
        const course = courseSelect ? courseSelect.value : 'general';
        const sem = semSelect.value;
        const dataSource = course === 'healthcare' ? healthcareSubjectsData : generalSubjectsData;

        subjSelect.innerHTML = '<option value="">-- Select Subject --</option>';
        if (sem && dataSource[sem]) {
            dataSource[sem].forEach(subj => {
                const opt = document.createElement('option');
                opt.value = subj;
                opt.innerText = subj;
                subjSelect.appendChild(opt);
            });
        }
    }

    if (courseSelect) {
        courseSelect.addEventListener('change', updateOptions);
    }
    semSelect.addEventListener('change', updateOptions);
    updateOptions();
}

populateSubjects('vod-course', 'vod-semester', 'vod-subject');
populateSubjects('live-course', 'live-semester', 'live-subject');
  
  // ==========================================
  // FRONTEND BACKUP SCHEDULER
  // ==========================================
  setInterval(async () => {
      if (!window.liveQueueItemsData) return;
      const now = Date.now();
      const token = localStorage.getItem('teams_gh_pat');
      if (!token) return; // If no token in browser, we can't do the backup trigger.

      for (const item of window.liveQueueItemsData) {
          if (item.status === 'WAITING' && item.scheduledTime > 0) {
              // Same time window as backend: 10 mins before to 5 mins after
              if (now >= item.scheduledTime - (10 * 60 * 1000) && now <= item.scheduledTime + (5 * 60 * 1000)) {
                  
                  if (!window.autoTriggerFired) {
                      window.autoTriggerFired = true;
                      setTimeout(() => window.autoTriggerFired = false, 300000); // 5 min cooldown
                      
                      try {
                          console.log('[BackupTrigger] Firing GitHub Action for', item.title);
                          const response = await fetch('https://api.github.com/repos/onessingh/teams-bot/dispatches', {
                              method: 'POST',
                              headers: {
                                  'Accept': 'application/vnd.github.v3+json',
                                  'Authorization': 'token ' + token
                              },
                              body: JSON.stringify({ event_type: 'start-live-processing' })
                          });
                          
                          if (response.ok) {
                              console.log('[BackupTrigger] Successfully fired!');
                          } else if (response.status === 401) {
                              console.log('[BackupTrigger] Token expired or invalid.');
                              localStorage.removeItem('teams_gh_pat');
                              window.autoTriggerFired = false;
                          } else {
                              console.log('[BackupTrigger] Error', response.status);
                          }
                      } catch (e) {
                          console.log('[BackupTrigger] Failed', e);
                      }
                  }
              }
          }
      }
  }, 30000); // Check every 30 seconds





// Improved Auto-Trigger with UI Countdown
setInterval(async () => {
    if (!window.liveQueueItemsData) return;
    const now = Date.now();
    for (const item of window.liveQueueItemsData) {
        if (item.status === 'WAITING' && item.scheduledTime > 0) {
            const timeDiff = item.scheduledTime - now;
            const elId = `live-elapsed-${item.id}`;
            const elapsedDiv = document.getElementById(elId);
            
            // If within 10 mins, trigger
            if (now >= item.scheduledTime - (10 * 60 * 1000) && now <= item.scheduledTime + (5 * 60 * 1000)) {
                if (elapsedDiv) elapsedDiv.innerHTML = '<span class="text-blue-600">Auto-triggering now...</span>';
                
                if (!window.autoTriggerFired) {
                    window.autoTriggerFired = true;
                    setTimeout(() => window.autoTriggerFired = false, 300000); // 5 min cooldown
                    
                    // Call GitHub API directly (don't rely on button which may open token modal)
                    const token = localStorage.getItem('teams_gh_pat');
                    if (!token) {
                        // silently fail, backend scheduler will handle it
                        window.autoTriggerFired = false; // reset so user can fix and it retries
                    } else {
                        try {
                            const response = await fetch('https://api.github.com/repos/onessingh/teams-bot/dispatches', {
                                method: 'POST',
                                headers: {
                                    'Accept': 'application/vnd.github.v3+json',
                                    'Authorization': 'token ' + token
                                },
                                body: JSON.stringify({ event_type: 'start-live-processing' })
                            });
                            if (response.ok) {
                                if (elapsedDiv) elapsedDiv.innerHTML = '<span class="text-green-600 font-bold">Auto-triggered! Bot joining in ~2 mins...</span>';
                                console.log('[AutoTrigger] Successfully fired for:', item.title);
                            } else if (response.status === 401) {
                                if (elapsedDiv) elapsedDiv.innerHTML = '<span class="text-red-600 font-bold">Token expired! Click Start Live Bot to re-enter.</span>';
                                localStorage.removeItem('teams_gh_pat');
                                window.autoTriggerFired = false;
                            } else {
                                if (elapsedDiv) elapsedDiv.innerHTML = `<span class="text-orange-600">GitHub error ${response.status}. Retrying in 5 min...</span>`;
                            }
                        } catch(e) {
                            if (elapsedDiv) elapsedDiv.innerHTML = '<span class="text-orange-600">Network error. Retrying in 5 min...</span>';
                            window.autoTriggerFired = false;
                        }
                    }
                }
            } else if (timeDiff > 0) {
                // Show countdown until 10 mins before scheduled start
                const mins = Math.floor(timeDiff / 60000);
                const triggerMins = mins - 10;
                if (triggerMins > 0) {
                    if (elapsedDiv) elapsedDiv.innerHTML = `<span class="text-gray-500">Auto-trigger in ${triggerMins} min${triggerMins > 1 ? 's' : ''}...</span>`;
                } else {
                    if (elapsedDiv) elapsedDiv.innerHTML = `<span class="text-blue-500 font-medium">Triggering in &lt; 1 min...</span>`;
                }
            }
        }
    }
}, 5000); // Check every 5 seconds for responsive UI

window.retryLiveUpload = async function(id) {
    if (!confirm("Do you want to re-try YouTube upload for this class?")) return;
    try {
        await update(ref(db, `live_queue/${id}`), {
            status: 'RETRY_REQUESTED',
            error: null,
            updatedAt: Date.now()
        });
        const token = localStorage.getItem('teams_gh_pat');
        let dispatched = false;
        if (token) {
            const launched = await triggerLiveBotDispatch(token, 1);
            if (launched > 0) dispatched = true;
        }
        if (dispatched) {
            alert('✅ Retry requested & GitHub Worker launched! Re-uploading video backup now...');
        } else {
            alert('📝 Retry requested in DB! Automated scheduler will pick this up in ~5 min, or click "Start Live Bot" / save GitHub token to run now.');
        }
    } catch(e) {
        alert('Error requesting retry: ' + e.message);
    }
};

window.retryVodUpload = async function(id) {
    if (!confirm("Do you want to re-try YouTube upload for this class?")) return;
    try {
        await update(ref(db, `queue/${id}`), {
            status: 'RETRY_REQUESTED',
            error: null,
            updatedAt: Date.now()
        });
        const token = localStorage.getItem('teams_gh_pat');
        let dispatched = false;
        if (token) {
            try {
                await triggerGitHubAction(token);
                dispatched = true;
            } catch(e) {}
        }
        if (dispatched) {
            alert('✅ Retry requested & GitHub Worker launched! Re-uploading video backup now...');
        } else {
            alert('📝 Retry requested in DB! Click "Start Cloud Bot" to launch the worker immediately.');
        }
    } catch(e) {
        alert('Error requesting retry: ' + e.message);
    }
};

window.retrySolmates = async function(id, queueName = 'live_queue') {
    if (!confirm("Do you want to re-try publishing this class to Solmates website?")) return;
    try {
        await update(ref(db, `${queueName}/${id}`), {
            status: 'RETRY_REQUESTED',
            solmates_error: null,
            updatedAt: Date.now()
        });
        const token = localStorage.getItem('teams_gh_pat');
        let dispatched = false;
        if (token) {
            try {
                if (queueName === 'live_queue') {
                    const launched = await triggerLiveBotDispatch(token, 1);
                    if (launched > 0) dispatched = true;
                } else {
                    await triggerGitHubAction(token);
                    dispatched = true;
                }
            } catch(e) {
                console.error('Trigger dispatch error:', e);
            }
        }
        if (dispatched) {
            alert('✅ Solmates retry requested & Cloud Bot launched! Publishing to Solmates website now...');
        } else {
            alert('📝 Solmates retry requested in DB! Automated scheduler will pick this up, or click "Start Live Bot" / "Start Cloud Bot".');
        }
    } catch(e) {
        alert('Error requesting Solmates retry: ' + e.message);
    }
};





