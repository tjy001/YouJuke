/**
 * Service Worker (Background Script) for the YouTube Jukebox Extension.
 * Manages the playlist state, playback logic, and communicates with the content script
 * injected into the main YouTube window.
 */

// --- Global State Management ---
let playlist = [];
let currentIndex = -1;
let isPlaying = false; // Tracks if playback is currently active

const STATE_KEY = 'jukeboxState';
const YOUTUBE_URL_REGEX = /^(https?:\/\/)?(www\.)?(youtube\.com|youtu\.be)\/.+/;

// --- Persistence (Saving and Loading State) ---

async function saveState() {
    await chrome.storage.local.set({
        [STATE_KEY]: { playlist, currentIndex, isPlaying }
    });
}

async function loadState() {
    const data = await chrome.storage.local.get(STATE_KEY);
    const savedState = data[STATE_KEY];

    if (savedState) {
        playlist = savedState.playlist || [];
        currentIndex = savedState.currentIndex !== undefined ? savedState.currentIndex : -1;
        isPlaying = savedState.isPlaying !== undefined ? savedState.isPlaying : false;
    } else {
        await saveState(); 
    }
    return { playlist, currentIndex, isPlaying };
}

loadState();


// --- Utility Functions for Video ID and Title Fetch ---

/**
 * Utility function to extract the YouTube video ID from a URL.
 */
function getVideoIdFromUrl(url) {
    if (!url) return null;
    try {
        const urlObj = new URL(url);
        // Handle standard watch URL (?v=videoId)
        const v = urlObj.searchParams.get('v');
        if (v) return v;

        // Handle short-form youtu.be links (e.g., /videoId)
        if (urlObj.hostname.includes('youtu.be')) {
            const pathSegments = urlObj.pathname.split('/').filter(p => p);
            return pathSegments[pathSegments.length - 1];
        }
        return null;
    } catch (e) {
        return null;
    }
}


/**
 * Fetches the video title using the YouTube oEmbed endpoint.
 * This is the primary method for fetching titles when adding a track.
 * @param {string} videoUrl - The full YouTube URL.
 * @returns {Promise<string>} The video title or a fallback string on failure.
 */
async function fetchVideoTitleFromOembed(videoUrl) {
    const videoId = getVideoIdFromUrl(videoUrl);
    const fallbackTitle = videoId ? videoId : 'N/A';

    try {
        // Construct the oEmbed endpoint URL
        const oembedUrl = `https://www.youtube.com/oembed?url=${encodeURIComponent(videoUrl)}&format=json`;

        const response = await fetch(oembedUrl);

        if (!response.ok) {
            // Handle HTTP errors (e.g., 404 for private/deleted/region-blocked videos)
            console.warn(`Jukebox: oEmbed fetch failed with status ${response.status} for URL: ${videoUrl}`);
            return `[Video Unavailable] ${fallbackTitle}`; 
        }

        const data = await response.json();
        
        if (data.title) {
            return data.title;
        }

    } catch (e) {
        console.error("Jukebox: Error fetching title via oEmbed:", e);
    }
    
    // Fallback if fetch fails or title is missing from JSON
    return `[Title Fetch Error] ${fallbackTitle}`; 
}


// --- Utility: Get Active YouTube Tab ---

/**
 * Finds the currently active and focused YouTube video tab that is fully loaded.
 * @returns {Promise<{id: number, url: string}|null>} The ID and URL of the active tab, or null if none is found.
 */
async function getActiveYouTubeTab() {
    const tabs = await chrome.tabs.query({
        url: "*://www.youtube.com/watch?v=*" 
    });

    const readyTabs = tabs.filter(tab => tab.status === 'complete');

    if (readyTabs.length > 0) {
        return { id: readyTabs[0].id, url: readyTabs[0].url };
    }
    return null;
}

/**
 * Waits for a specific tab to finish loading (status becomes 'complete').
 * @param {number} tabId - The ID of the tab to monitor.
 * @returns {Promise<void>} Resolves when the tab status is 'complete'.
 */
function waitForTabLoad(tabId) {
    return new Promise(resolve => {
        const listener = (updatedTabId, changeInfo) => {
            // Check for loading status and the correct tab ID
            if (updatedTabId === tabId && changeInfo.status === 'complete') {
                chrome.tabs.onUpdated.removeListener(listener);
                resolve();
            }
        };
        chrome.tabs.onUpdated.addListener(listener);
    });
}


// --- Content Script Communication ---

/**
 * Sends a message to the content script, handling tab creation and injection if necessary.
 * @param {string} action - The action command for the content script.
 * @param {object} [data={}] - Additional data for the content script (e.g., track URL).
 * @param {string} [urlToPlay] - The URL to open if no active tab is found (only needed for PLAY_VIDEO action).
 * @returns {Promise<object>} The response object from the content script.
 */
async function sendActionToContentScript(action, data = {}, urlToPlay = null) {
    let activeTab = await getActiveYouTubeTab();
    let tabId;
    let newTabCreated = false;

    if (activeTab === null) {
        // --- STEP 1: If no YouTube tab is found, create one for playback ---
        if (action === 'PLAY_VIDEO' && urlToPlay) {
            console.log("Jukebox: No active YouTube tab. Creating new tab for playback...");
            
            const newTab = await chrome.tabs.create({ url: urlToPlay, active: true });
            tabId = newTab.id;
            newTabCreated = true;
            
            // Wait for the new tab to fully load
            await waitForTabLoad(tabId);
            
            activeTab = { id: tabId, url: urlToPlay };
            
        } else {
            // Not a playback command, or missing URL when trying to play
            return { status: 'error', message: 'Please open a fully loaded YouTube video page to control playback or ensure a URL is provided.' };
        }
    } else {
        tabId = activeTab.id;
    }
    
    // Helper function to send the message
    const trySendMessage = async (attemptAction) => {
        try {
            // Send the new action and any associated data (like the URL)
            const response = await chrome.tabs.sendMessage(tabId, { action: attemptAction, ...data });
            if (!response) {
                 return { status: 'error', message: 'Content script failed to return a response.' };
            }
            return response;
        } catch (e) {
            // Common errors indicating the content script isn't running
            if (e.message.includes('Could not establish connection') || e.message.includes('Receiving end does not exist')) {
                return { status: 'retry_needed', error: e.message };
            }
            console.error("Jukebox: Error sending message to content script:", e);
            return { status: 'error', message: `Content script communication failed: ${e.message}` };
        }
    };
    
    // 2. First attempt to send message using the original action
    let response = await trySendMessage(action);

    // 3. If retry is needed (script not running) OR a new tab was just created, inject the script
    if (response.status === 'retry_needed' || newTabCreated) {
        console.log("Jukebox: Content script not found or new tab created. Dynamically injecting...");
        try {
            await chrome.scripting.executeScript({
                target: { tabId: tabId },
                files: ['content_script.js'] 
            });
            console.log("Jukebox: Injection complete. Retrying message...");
            
            // If we created a new tab, we send RESUME_VIDEO to start playback after page load/injection.
            // Otherwise, we retry the original action (e.g., PAUSE).
            const finalAction = newTabCreated ? 'RESUME_VIDEO' : action; 

            // 4. Second attempt after injection
            response = await trySendMessage(finalAction);

            if (response.status === 'retry_needed') {
                 return { status: 'error', message: 'Failed to establish connection even after dynamic injection.' };
            }

        } catch (e) {
            console.error("Jukebox: Script injection failed:", e);
            return { status: 'error', message: `Failed to inject content script. Check manifest permissions. Error: ${e.message}` };
        }
    }
    
    return response;
}

function broadcastStateUpdate() {
    chrome.runtime.sendMessage({ command: 'UPDATE_UI', playlist, currentIndex, isPlaying });
}

// --- Playback Logic ---

async function startPlayback() {
    if (playlist.length === 0) {
        isPlaying = false;
        await saveState();
        broadcastStateUpdate();
        return { status: 'error', message: 'Playlist is empty.' };
    }

    if (currentIndex < 0 || currentIndex >= playlist.length) {
        currentIndex = 0; // Start at the beginning
    }

    const track = playlist[currentIndex];
    
    isPlaying = true;
    await saveState(); 
    
    // Pass the track URL here for the tab creation logic AND content script comparison
    const response = await sendActionToContentScript(
        'PLAY_VIDEO', 
        { url: track.url, index: currentIndex }, 
        track.url // URL to play if a new tab is required
    );

    if (response.status === 'error') {
        isPlaying = false;
        await saveState();
        broadcastStateUpdate(); 
        return response; 
    }

    // The logic to update title from content script response remains here as a fallback
    if (response.status === 'success' && response.title) {
        track.title = response.title;
        await saveState(); 
    }
    
    broadcastStateUpdate();
    return { status: 'success' };
}

async function pausePlayback() {
    isPlaying = false;
    await saveState();
    // Use PAUSE_VIDEO action
    await sendActionToContentScript('PAUSE_VIDEO'); 
    broadcastStateUpdate();
    return { status: 'success' };
}

async function playNext() {
    if (playlist.length === 0) return { status: 'error', message: 'Playlist is empty.' };

    currentIndex = (currentIndex + 1) % playlist.length;
    return startPlayback();
}

async function playPrevious() {
    if (playlist.length === 0) return { status: 'error', message: 'Playlist is empty.' };

    currentIndex = (currentIndex - 1 + playlist.length) % playlist.length;
    return startPlayback();
}

async function playTrack(index) {
    // Toggle play/pause if clicking the currently playing track
    if (index === currentIndex) {
        return isPlaying ? pausePlayback() : startPlayback();
    }
    
    if (index >= 0 && index < playlist.length) {
        currentIndex = index;
        return startPlayback();
    }
    return { status: 'error', message: 'Invalid track index.' };
}


// --- Message Listener (Handles commands from Popup UI and Content Script) ---

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    const isAsync = true; 

    const handleCommand = async () => {
        try {
            let result = { status: 'success' };

            switch (request.command) {
                
                case 'ADD_TRACK':
                    // NOTE: track must be declared as 'let' or modified via index to update it
                    let track = request.track;
                    
                    if (!YOUTUBE_URL_REGEX.test(track.url)) {
                        result = { status: 'error', message: 'Invalid YouTube URL.' };
                        break;
                    }
                    
                    // 1. Fetch the video title asynchronously using oEmbed
                    const title = await fetchVideoTitleFromOembed(track.url);
                    
                    // 2. Add the title and the extracted ID to the track object
                    const videoId = getVideoIdFromUrl(track.url);
                    track.title = title;
                    track.id = videoId; // Store ID for content script fallback logic
                    
                    // 3. Add to playlist and save state
                    playlist.push(track);
                    await saveState();
                    
                    if (playlist.length === 1 && !isPlaying) {
                        result = await startPlayback();
                    } else {
                        broadcastStateUpdate();
                    }
                    break;

                case 'REMOVE_TRACK':
                    const index = request.index;
                    if (index === currentIndex) {
                        await pausePlayback(); 
                    }
                    
                    if (index >= 0 && index < playlist.length) {
                        playlist.splice(index, 1);
                        if (currentIndex >= playlist.length) {
                            currentIndex = playlist.length > 0 ? playlist.length - 1 : -1;
                        } else if (index < currentIndex) {
                            currentIndex--;
                        }
                        
                        if (isPlaying && playlist.length > 0 && index !== currentIndex) {
                            await startPlayback();
                        } else {
                            await saveState();
                            broadcastStateUpdate();
                        }
                    } else {
                        result = { status: 'error', message: 'Invalid index for removal.' };
                    }
                    break;

                case 'PLAY_TRACK':
                    result = await playTrack(request.index);
                    break;

                case 'PLAY':
                    result = await startPlayback();
                    break;
                    
                case 'PAUSE':
                    result = await pausePlayback();
                    break;

                case 'PLAY_NEXT':
                    result = await playNext();
                    break;

                case 'PLAY_PREVIOUS':
                    result = await playPrevious();
                    break;
                    
                case 'GET_PLAYLIST':
                    const state = await loadState(); 
                    sendResponse({ status: 'success', ...state }); 
                    return; 

                case 'TRACK_ENDED':
                    result = await playNext();
                    break;
                
                // --- UPDATE_TITLE: Content Script Fallback ---
                case 'UPDATE_TITLE':
                    const updatedTitle = request.title;
                    const updatedUrl = request.url;
                    
                    const currentVideoId = getVideoIdFromUrl(updatedUrl);

                    // Find the track in the playlist that matches the video ID
                    // The track object should now have a unique 'id' property.
                    const trackToUpdate = playlist.find(t => t.id === currentVideoId);
                    
                    if (trackToUpdate) {
                        
                        // 💥 CRITICAL FIX: Skip the update if the title is already stable/clean.
                        // We check if the existing title still looks like a raw ID or a fetch error.
                        if (trackToUpdate.title !== trackToUpdate.id && trackToUpdate.title !== 'N/A') {
                            console.log(`Jukebox SW: Title already clean for ID ${currentVideoId}. Skipping content script update.`);
                            return; 
                        }
                        
                        // (KIV) Only proceed with the update if the new title is clean and better than the old one.
                        /* if (updatedTitle && updatedTitle.length > 5 && updatedTitle !== currentTitle) {
                            console.log(`Jukebox SW: Updating placeholder title for ID ${currentVideoId} to: ${updatedTitle}`);
                            trackToUpdate.title = updatedTitle;
                            await saveState();
                            broadcastStateUpdate();
                        } else {
                            console.log(`Jukebox SW: Content script title not an improvement for ID ${currentVideoId}. Skipping.`);
                        } */
                        
                    } else {
                        console.warn(`Jukebox SW: Received title update for ID not found in playlist: ${currentVideoId}. URL: ${updatedUrl}`);
                    }
                    return;
                    
                default:
                    result = { status: 'error', message: `Unknown command: ${request.command}` };
            }
            
            sendResponse(result);

        } catch (e) {
            console.error('Service Worker Command Error:', e);
            sendResponse({ status: 'error', message: e.message || 'An unexpected error occurred in the service worker.' });
        }
    };

    handleCommand();

    return isAsync; 
});