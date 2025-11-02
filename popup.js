/**
 * UI Script for the YouTube Jukebox Extension Popup.
 * Handles all user interactions and synchronizes the display state with the Service Worker.
 */

// --- DOM Element References ---
const playlistElement = document.getElementById('playlist-items');
const videoUrlInput = document.getElementById('video-url-input');
const addVideoButton = document.getElementById('add-video-btn');
const mainPlayPauseButton = document.getElementById('main-play-pause-btn');
const playPauseIcon = document.getElementById('play-pause-icon');
const messageBox = document.getElementById('message-box');

// --- State and Commands ---
let currentPlaylist = [];
let currentTrackIndex = -1;
let isPlaying = false;

// --- Utility Functions ---

/**
 * Sends a command to the Service Worker and returns the response.
 * @param {string} command - The command to execute (e.g., 'GET_PLAYLIST').
 * @param {object} [data={}] - Optional data to send with the command.
 * @returns {Promise<object>} The response object from the Service Worker.
 */
function sendCommand(command, data = {}) {
    return new Promise((resolve, reject) => {
        chrome.runtime.sendMessage({ command, ...data }, (response) => {
            // Check for connection error (port closed)
            if (chrome.runtime.lastError) {
                console.error("Service Worker Communication Error:", chrome.runtime.lastError.message);
                return reject({ status: 'error', message: chrome.runtime.lastError.message });
            }
            // If the Service Worker sends back an error status (e.g., 'Invalid URL')
            if (response && response.status === 'error') {
                return reject(response);
            }
            // Success case
            resolve(response);
        });
    });
}

/**
 * Displays a temporary message to the user.
 * @param {string} message - The message content.
 * @param {string} type - 'success', 'error', or 'info'.
 */
function displayMessage(message, type = 'info') {
    messageBox.textContent = message;
    messageBox.className = 'p-2 rounded-md text-sm transition-opacity duration-300';
    
    // Assign color classes based on message type (using assumed Tailwind equivalents for local CSS)
    if (type === 'error') {
        messageBox.style.backgroundColor = 'rgba(243, 139, 168, 0.2)'; // Light Red
        messageBox.style.color = '#f38ba8'; // Red text
    } else if (type === 'success') {
        messageBox.style.backgroundColor = 'rgba(166, 227, 161, 0.2)'; // Light Green
        messageBox.style.color = '#a6e3a1'; // Green text
    } else {
        messageBox.style.backgroundColor = 'rgba(137, 180, 250, 0.1)'; // Light Blue
        messageBox.style.color = '#89b4fa'; // Blue text
    }

    messageBox.style.opacity = 1;

    setTimeout(() => {
        messageBox.style.opacity = 0;
    }, 3000);
}


// --- Rendering and UI Logic ---

/**
 * Renders the entire playlist and updates the play/pause state.
 */
function renderState() {
    // 1. Clear previous list items
    playlistElement.innerHTML = '';

    // 2. Update main play/pause button icon and color
    playPauseIcon.textContent = isPlaying ? '⏸️' : '▶️';
    // Updated: Play is Mint Green, Pause is Mauve
    mainPlayPauseButton.style.backgroundColor = isPlaying ? '#cba6f7' : '#a6e3a1'; 

    // 3. Render Playlist Items
    currentPlaylist.forEach((track, index) => {
        const listItem = document.createElement('div');
        listItem.className = 'playlist-item';
        
        // Highlight the currently playing track
        if (index === currentTrackIndex) {
            listItem.classList.add('is-current-track');
        }

        // Display video ID (or title if available)
        const trackTitle = document.createElement('span');
        // Fallback to displaying the video ID if a title hasn't been fetched yet
        trackTitle.textContent = track.title || track.id || track.url.substring(track.url.length - 11);
        trackTitle.className = 'track-title';
        
        // --- Controls Group ---
        const controls = document.createElement('div');
        controls.className = 'controls-group';

        // Play/Toggle Button (Individual track)
        const toggleBtn = document.createElement('button');
        toggleBtn.textContent = (index === currentTrackIndex && isPlaying) ? '❚❚' : '▶';
        toggleBtn.className = 'control-btn toggle-btn';
        toggleBtn.title = (index === currentTrackIndex && isPlaying) ? 'Pause' : 'Play This Track';
        
        toggleBtn.addEventListener('click', () => {
            // Note: We are using the Service Worker command 'PLAY_TRACK' which handles both playing and toggling.
            sendCommand('PLAY_TRACK', { index: index })
                .then(response => {
                    // State will be re-rendered via the listener below
                })
                .catch(error => displayMessage(`Failed to play track: ${error.message}`, 'error'));
        });
        controls.appendChild(toggleBtn);
        
        // Remove Button
        const removeBtn = document.createElement('button');
        removeBtn.textContent = '❌';
        removeBtn.className = 'control-btn remove-btn';
        removeBtn.title = 'Remove Track';
        
        removeBtn.addEventListener('click', () => {
            sendCommand('REMOVE_TRACK', { index: index })
                .then(() => {
                    // Re-render handled by the global listener
                })
                .catch(error => displayMessage(`Failed to remove track: ${error.message}`, 'error'));
        });
        controls.appendChild(removeBtn);

        // Append elements to the list item
        listItem.appendChild(trackTitle);
        listItem.appendChild(controls);
        playlistElement.appendChild(listItem);
    });

    if (currentPlaylist.length === 0) {
        playlistElement.innerHTML = '<p class="text-gray-500 text-center p-4">Playlist is empty. Add a YouTube URL!</p>';
    }
}

/**
 * Fetches the current state from the Service Worker and renders it.
 */
function fetchAndRenderState() {
    sendCommand('GET_PLAYLIST')
        .then(state => {
            // Update local state from Service Worker response
            currentPlaylist = state.playlist || [];
            currentTrackIndex = state.currentIndex !== undefined ? state.currentIndex : -1;
            isPlaying = state.isPlaying !== undefined ? state.isPlaying : false; 

            renderState();
        })
        .catch(error => {
             displayMessage(`Failed to get initial state: ${error.message}`, 'error');
             console.error('Failed to get initial state from Service Worker:', error);
        });
}

// --- Event Handlers ---

/**
 * Handler for the main Play/Pause button.
 */
function handleMainPlayPause() {
    // Use local isPlaying state to determine the command
    const newCommand = isPlaying ? 'PAUSE' : 'PLAY';
    
    sendCommand(newCommand)
        .then(() => {
            // No optimistic update, rely on fetchAndRenderState() which is called via the broadcast listener
            // If the command was a success, the Service Worker broadcasts an UPDATE_UI message.
        })
        .catch(error => displayMessage(`Playback error: ${error.message}`, 'error'));
}

/**
 * Handler for the Next button.
 */
function handlePlayNext() {
    sendCommand('PLAY_NEXT')
        .catch(error => displayMessage(`Play Next failed: ${error.message}`, 'error'));
}

/**
 * Handler for the Previous button.
 */
function handlePlayPrevious() {
    sendCommand('PLAY_PREVIOUS')
        .catch(error => displayMessage(`Play Previous failed: ${error.message}`, 'error'));
}


/**
 * Handler for adding a new video URL.
 */
function handleAddVideo() {
    const url = videoUrlInput.value.trim();
    if (!url) {
        displayMessage('Please enter a YouTube URL.', 'info');
        return;
    }
    
    // Simple object structure for Service Worker consumption
    const track = {
        url: url,
        // The Service Worker will handle extracting the ID for state management
        id: url.includes('v=') ? url.split('v=')[1].substring(0, 11) : url
    };
    
    sendCommand('ADD_TRACK', { track: track })
        .then(response => {
            if (response.status === 'success') {
                videoUrlInput.value = ''; // Clear input on success
                displayMessage('Video added successfully!', 'success');
                // State update handled by listener below
            } else {
                 displayMessage(`Error adding video: ${response.message}`, 'error');
            }
        })
        .catch(error => displayMessage(`Add video failed: ${error.message}`, 'error'));
}

// --- Initialization and Listeners ---

function initialize() {
    // 1. Initial State Fetch and Render
    fetchAndRenderState();

    // 2. Global Listener for Service Worker Broadcasts
    // This listener catches state changes initiated by the content script (e.g., track ended) or the SW logic itself
    chrome.runtime.onMessage.addListener((request) => {
        // Consolidated listener for all state-changing commands
        if (request.command === 'UPDATE_UI') {
            // Use the broadcast data to update state directly, avoiding another trip to the SW
            currentPlaylist = request.playlist || [];
            currentTrackIndex = request.currentIndex !== undefined ? request.currentIndex : -1;
            isPlaying = request.isPlaying !== undefined ? request.isPlaying : false;
            
            // Re-render the UI with the received state
            renderState();
        }
    });

    // 3. Attach DOM Event Listeners
    addVideoButton.addEventListener('click', handleAddVideo);
    mainPlayPauseButton.addEventListener('click', handleMainPlayPause);
    document.getElementById('next-btn').addEventListener('click', handlePlayNext); 
    document.getElementById('previous-btn').addEventListener('click', handlePlayPrevious); 
}

// Start the application after the DOM is fully loaded
document.addEventListener('DOMContentLoaded', initialize);