(function() {

    // --- GUARD CLAUSE: Prevent script from running multiple times on SPA navigation ---
    if (window.jukeboxContentScriptLoaded) {
        // If the script has already been initialized (the original problem), exit silently.
        return; 
    }
    window.jukeboxContentScriptLoaded = true; // Mark script as initialized

    // Move variable declaration inside the protected scope
    let isEndingTriggered = false; 

    /**
     * Content Script for YouTube Jukebox.
     * This script runs directly on the YouTube page and controls the video player.
     */

    // Function to find the video element in the DOM
    function getVideoElement() {
        // Standard YouTube video element
        return document.querySelector('video');
    }

    // Utility to extract video ID for reliable URL comparison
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
            // Handle invalid URLs gracefully
            return null;
        }
    }


    /**
     * Loads a new video URL and handles playback control.
     * @param {string|null} url - The new YouTube video URL. Null for pause/resume only.
     * @param {string} command - 'PLAY_VIDEO', 'PAUSE_VIDEO', or 'RESUME_VIDEO'
     */
    function controlPlayback(url, command) {
        const video = getVideoElement();

        if (!video) {
            return { status: 'error', message: 'Video player element not found.' };
        }

        const currentVideoId = getVideoIdFromUrl(window.location.href);
        const requestedVideoId = url ? getVideoIdFromUrl(url) : currentVideoId;
        
        // --- 1. HANDLE NAVIGATION (Prevents unnecessary reloads) ---
        // Only navigate if the video ID is different
        if (url && requestedVideoId && requestedVideoId !== currentVideoId) {
            console.log(`Jukebox: Navigating from ID: ${currentVideoId || 'None'} to new ID: ${requestedVideoId}`);
            // Navigate using a clean URL to ensure proper page load
            window.location.href = `https://www.youtube.com/watch?v=${requestedVideoId}`;
            
            // Return success as the page is reloading
            return { status: 'success', message: 'Navigating to new video URL.' };
        }
        
        // Reset the end trigger flag when a new playback command is received
        if (command === 'PLAY_VIDEO' || command === 'RESUME_VIDEO') {
            isEndingTriggered = false; // Reset flag for new track
        }
        
        // --- 2. HANDLE PLAY/PAUSE/RESUME ---
        
        if (command === 'PLAY_VIDEO' || command === 'RESUME_VIDEO') {
            // Use native video element methods for reliability
            video.play().then(() => {
                console.log('Jukebox: Video started playing.');
            }).catch(error => {
                // This often happens due to browser autoplay restrictions. Log warning.
                console.warn('Jukebox: Playback blocked. User may need to interact with the page first. Error:', error);
            });
        } else if (command === 'PAUSE_VIDEO') {
            video.pause();
            console.log('Jukebox: Video paused.');
        }
        
        // Get the video title for the Service Worker state
        // We rely on the Title Observer to send the *correct* title once loaded.
        // Return null here to prevent sending a stale/empty title immediately.
        
        return { status: 'success', title: null };
    }

    /**
     * Listener to handle the end of the video, checking multiple conditions for robustness.
     * This is called by both 'ended' and 'pause' listeners.
     */
    function handlePlayerEnd() {
        const video = getVideoElement();
        if (!video || video.duration === 0) return;

        // Check if the video is at the absolute end (standard HTML5 'ended' state)
        // OR if it's paused and within 1 second of its total duration (common YouTube end-card pause)
        const isNearEnd = (video.duration - video.currentTime) < 1; 

        // ONLY proceed if one of the end conditions is met AND the flag hasn't been set
        if (!isEndingTriggered && (video.ended || (video.paused && isNearEnd))) {
            
            isEndingTriggered = true; // Set flag immediately to prevent re-triggering
            
            console.log('Jukebox: Video end condition met. Notifying service worker.');
            
            // Wrap in try-catch to ignore 'Extension context invalidated' error
            // which occurs when the SW receives this message and immediately navigates the page.
            try {
                // Send message to Service Worker, which will then call playNext()
                chrome.runtime.sendMessage({ command: 'TRACK_ENDED' });
            } catch (e) {
                if (e.message.includes('context invalidated')) {
                    console.warn('Jukebox: Context invalidated. Expected during page navigation for next track.');
                } else {
                    console.error('Jukebox: Error during TRACK_ENDED message:', e);
                }
            }
        }
    }

    /**
     * Sets up listeners for video end events ('ended' and 'pause' near end).
     */
    function setupEndedListener() {
        const video = getVideoElement();
        
        if (!video) {
            // Retry if the element isn't there yet (YouTube dynamic loading)
            setTimeout(setupEndedListener, 500); 
            return;
        }
        
        // Use an attribute flag to prevent attaching duplicate listeners to the SAME element
        if (video.hasAttribute('data-jukebox-listener')) {
            return;
        }
        
        // FLAG: Set the attribute *before* adding the listeners
        video.setAttribute('data-jukebox-listener', 'true'); 
        
        // Listen for the standard 'ended' event
        video.addEventListener('ended', handlePlayerEnd);
        
        // Listen for the 'pause' event, which often occurs just before the video ends
        video.addEventListener('pause', handlePlayerEnd); 
        
        console.log('Jukebox: Video "ended" and "pause" listeners successfully attached.');
    }

    /**
     * Observer to detect when the video player is replaced (typical in SPA).
     * This ensures the listeners are always attached to the current video element.
     */
    function startPlayerObserver() {
        // Select the main player container (common selector for the whole video player block)
        const playerContainer = document.querySelector('ytd-player'); 
        
        if (!playerContainer) {
            // Try again after a short delay if the container isn't ready
            setTimeout(startPlayerObserver, 500); 
            return;
        }
        
        // Set up the initial listener
        setupEndedListener(); 

        // Observer to watch for DOM changes within the player container
        const observer = new MutationObserver((mutationsList, observer) => {
            for (const mutation of mutationsList) {
                // We check for changes in the video element itself or its parent container
                if (mutation.type === 'childList' || mutation.type === 'attributes') {
                    const newVideo = getVideoElement();
                    const currentVideo = mutation.target.querySelector('video') || newVideo;
                    
                    // If a new video element appears (or the old one is replaced), re-attach the listener
                    // The re-attachment is guarded by the 'data-jukebox-listener' attribute inside setupEndedListener()
                    if (currentVideo && !currentVideo.hasAttribute('data-jukebox-listener')) {
                        console.log('Jukebox: Video player element change detected. Re-attaching listener.');
                        setupEndedListener();
                    }
                }
            }
        });

        // Configuration for the observer: watch for child additions/removals and attribute changes
        observer.observe(playerContainer, { childList: true, subtree: true, attributes: true, attributeFilter: ['src'] });
        console.log('Jukebox: Player container observer started.');
    }

	/**
	 * Observes the <title> HTML element to detect when the tab title changes 
	 * and sends an update to the Service Worker.
	 */
	function startTitleObserver() {
		// Target the <title> element directly for the most stable result.
		const titleElement = document.querySelector('title');
		
		if (!titleElement) {
			// This is highly unlikely, but keep the fallback
			setTimeout(startTitleObserver, 500); 
			return;
		}

		let titleUpdateSent = false;
		let currentUrl = window.location.href;

		const observer = new MutationObserver((mutationsList, observer) => {
			// The new title is the text content of the <title> tag
			const fullTitle = titleElement.textContent.trim();
			
			// 🚨 DEBUG: Log the full title we extracted
			console.log(`Jukebox Debug: Tab Title Detected: "${fullTitle}"`);

			// Check if the current URL has changed (SPA navigation)
			if (currentUrl !== window.location.href) {
				// New video loaded. Reset state and allow update for the new URL.
				currentUrl = window.location.href;
				titleUpdateSent = false;
			}

			// 1. Check if the title is fully loaded (must contain " - YouTube")
			// 2. Check if we haven't sent the update yet for this URL
			if (!titleUpdateSent && fullTitle.includes(' - YouTube')) {
				
				// Extract the actual video title by removing the suffix
				const videoTitle = fullTitle.replace(' - YouTube', '').trim();
				
				if (videoTitle.length > 0) {
					titleUpdateSent = true;
					observer.disconnect(); // Stop observing once we have the stable title

					console.log('Jukebox: Stable Title Detected (from Tab Title). Sending update. Title:', videoTitle);
					
					// Send the title and current URL back to the Service Worker
					try {
						chrome.runtime.sendMessage({ 
							command: 'UPDATE_TITLE', 
							title: videoTitle, 
							url: currentUrl 
						});
					} catch (e) {
						console.error('Jukebox: Error sending title update:', e);
					}
				}
			}
		});

		// Configuration for the observer: watch for changes to the text content of the <title> tag
		observer.observe(titleElement, { subtree: true, characterData: true, childList: true });
		
		console.log('Jukebox: Title observer started on <title> element.');
	}


    // --- Message Listener from Service Worker ---

    chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
        let result = { status: 'error', message: 'Invalid action.' };

        // The 'url' is provided by the Service Worker only for PLAY_VIDEO
        const url = request.url || null; 
        
        switch (request.action) {
            case 'PLAY_VIDEO':
            case 'PAUSE_VIDEO':
            case 'RESUME_VIDEO':
                result = controlPlayback(url, request.action);
                break;
                
            default:
                console.warn('Jukebox: Unknown action:', request.action);
                result = { status: 'error', message: 'Unknown action.' };
        }

        // Always attempt to set up the listener after any player interaction (it's guarded against duplicates)
        setupEndedListener(); 
        
        sendResponse(result);
        // Return true to indicate we will respond asynchronously
        return true; 
    });


    // Start the observer and initial listener setup
    startPlayerObserver();
    // NEW: Start the separate title observer
    startTitleObserver();

})();