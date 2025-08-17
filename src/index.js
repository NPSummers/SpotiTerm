#!/usr/bin/env node

import fs from 'node:fs';
import path from 'node:path';
import blessed from 'blessed';
import MPV from 'node-mpv';
import mm from 'music-metadata';
import SpottyDL from 'spottydl';
import fetch from 'node-fetch';
import asciify from 'asciify-image';
import { execSync } from 'child_process';

// Input file or command-line argument
const SONG_FILE = path.resolve(process.cwd(), 'songs.txt');
// File that stores saved playlists (name + source)
const PLAYLISTS_FILE = path.resolve(process.cwd(), 'playlists.json');
const playlistUrl = process.argv[2]; // Command-line playlist URL
// Track the source (file path or spotify playlist URL) for the currently loaded playlist
let currentSource = playlistUrl || null;

// Ensure music directory exists
const musicDir = path.resolve(process.cwd(), 'music');
if (!fs.existsSync(musicDir)) {
    fs.mkdirSync(musicDir);
}

// Ensure album art temporary directory exists
const tempDir = path.resolve(process.cwd(), 'temp');
if (!fs.existsSync(tempDir)) {
    fs.mkdirSync(tempDir);
}

/**
 * Reads Spotify track URLs from songs.txt or track objects from a playlist URL.
 * @returns {Promise<Array<object>>} List of track objects in the format {file, title, artist, duration, trackInfo, albumArtUrl}.
 */
async function readSongList() {
    try {
        // Require a source passed on the command line. It can be a Spotify playlist URL
        // or a local file path that contains Spotify track URLs (one per line).
        if (!playlistUrl) throw new Error('No playlist source provided');

        // Spotify playlist URL
        if (playlistUrl.startsWith('https://open.spotify.com/playlist/')) {
            const match = playlistUrl.match(/https:\/\/open\.spotify\.com\/playlist\/([a-zA-Z0-9]+)/);
            if (!match) throw new Error(`Invalid Spotify playlist URL: ${playlistUrl}`);
            const playlistInfo = await SpottyDL.getPlaylist(playlistUrl);
            const tracks = playlistInfo.tracks || [];
            if (tracks.length === 0) throw new Error('No tracks found in playlist');
            const playlist = [];
            for (const trackInfo of tracks) {
                const track = await fetchSpotifyTrack(trackInfo, true);
                if (track) playlist.push(track);
            }
            return playlist;
        }

        // Otherwise treat playlistUrl as a local file path
        const filePath = path.resolve(process.cwd(), playlistUrl);
        if (!fs.existsSync(filePath)) throw new Error(`Playlist file not found: ${filePath}`);
        const content = fs.readFileSync(filePath, 'utf8');
        const urls = content
            .split('\n')
            .map(line => line.trim())
            .filter(line => line && line.startsWith('https://open.spotify.com/track/'))
            .map(line => {
                const match = line.match(/https:\/\/open\.spotify\.com\/track\/([a-zA-Z0-9]+)/);
                if (!match) return null;
                return `https://open.spotify.com/track/${match[1]}`;
            })
            .filter(Boolean);
        if (urls.length === 0) throw new Error('No valid Spotify track URLs found in playlist file');
        const playlist = [];
        for (const trackUrl of urls) {
            const track = await fetchSpotifyTrack(trackUrl, false);
            if (track) playlist.push(track);
        }
        return playlist;
    } catch (err) {
        throw new Error('Could not read song list: ' + err.message);
    }
}

/**
 * Fetches track metadata and album art URL using spottydl.
 * @param {string|object} trackInput - Spotify track URL or track object from getPlaylist.
 * @param {boolean} isTrackObject - True if trackInput is a track object, false if it's a URL.
 * @returns {Promise<{file: string, title: string, artist: string, duration: number, trackInfo: object, albumArtUrl: string}>} Track info.
 */
async function fetchSpotifyTrack(trackInput, isTrackObject) {
    try {
        let trackInfo;
        if (isTrackObject) {
            trackInfo = trackInput; // Already a track object from getPlaylist
        } else {
            trackInfo = await SpottyDL.getTrack(trackInput); // Fetch track metadata from URL
        }

        const trackTitle = trackInfo.title || 'Unknown Title';
        const trackArtist = trackInfo.artist || 'Unknown Artist';
        const duration = trackInfo.duration || 0;

        // File path for the track
        const outputPath = path.join(musicDir, `${trackTitle}.mp3`);

        // Fetch album metadata to get album art
        let albumArtUrl = trackInfo.albumCoverURL || '';
        if (!albumArtUrl && trackInfo.album && trackInfo.album.url) {
            try {
                const albumInfo = await SpottyDL.getAlbum(trackInfo.album.url);
                albumArtUrl = albumInfo.cover || '';
            } catch (err) {
                console.warn(`Could not fetch album art for "${trackTitle}":`, err.message);
            }
        }

        return {
            file: outputPath,
            title: trackTitle,
            artist: trackArtist,
            duration,
            trackInfo,
            albumArtUrl,
        };
    } catch (err) {
        console.error(`Error fetching metadata for "${isTrackObject ? trackInput.title : trackInput}":`, err.message);
        return null;
    }
}

/**
 * Downloads a track and retrieves its duration if needed.
 * @param {object} track - Track object containing trackInfo and file path.
 * @returns {Promise<boolean>} True if download succeeds, false otherwise.
 */
async function downloadTrack(track) {
    try {
        if (!fs.existsSync(track.file)) {
            const downloadResult = await SpottyDL.downloadTrack(track.trackInfo, musicDir);
            if (downloadResult[0].status !== 'Success') {
                throw new Error(``);
            }
        }

        // Get duration from file if not provided
        if (track.duration === 0) {
            try {
                const metadata = await mm.parseFile(track.file);
                track.duration = metadata.format.duration || 0;
            } catch (err) {
                console.warn(`Could not read duration for "${track.title}":`, err.message);
            }
        }

        return true;
    } catch (err) {
        console.error(`Error downloading "${track.title}":`, err.message);
        return false;
    }
}

/**
 * Deletes a track file from the filesystem.
 * @param {string} filePath - Path to the track file.
 */
function deleteTrackFile(filePath) {
    try {
        if (fs.existsSync(filePath)) {
            fs.unlinkSync(filePath);
        }
    } catch (err) {
        console.error(`Error deleting "${filePath}":`, err.message);
    }
}

/**
 * Converts an image URL to ASCII art using asciify-image.
 * @param {string} imageUrl - URL of the album cover image.
 * @returns {Promise<string>} ASCII art string or fallback text.
 */
async function getAsciiArt(imageUrl) {
    if (!imageUrl) return 'No album art available';

    try {
        const response = await fetch(imageUrl);
        if (!response.ok) throw new Error('Failed to fetch image');

        const imagePath = path.join(tempDir, `album_${Date.now()}.jpg`);
        const buffer = await response.buffer();
        fs.writeFileSync(imagePath, buffer);

        const asciiArt = await asciify(imagePath, {
            fit: 'box',
            width: '40%', // Adjust to fit albumArtBox
            height: '60%',
            color: true, // Monochrome for terminal compatibility
        });

        fs.unlinkSync(imagePath); // Clean up temporary image
        return asciiArt;
    } catch (err) {
        console.error('Error processing album art:', err.message);
        return 'Failed to load album art';
    }
}

/* ----------------- Music player UI and logic ----------------- */

async function main() {
    // Build playlist from the command-line playlist source. The app requires a playlist source
    // to be passed as the first argument (either a Spotify playlist URL or a local file path).
    let playlist = await readSongList();

    // Initialize MPV player
    const player = new MPV({ audio_only: true }, ['--no-video']);
    if (typeof player.start === 'function') {
        await player.start();
    }

    // State
    let currentIndex = 0;
    let isPlaying = false;
    let lastPlayedFile = null; // Track the last played file for deletion
    let volume = 50; // Initial volume (0-100)

    // Download the first track immediately
    if (playlist.length > 0) {
        await downloadTrack(playlist[0]);
    }

    // Setup Blessed UI
    const screen = blessed.screen({ smartCSR: true, title: 'SpotiTerm' });

    // Attempt to set terminal size to rows x cols (rows=29, cols=97)
    function setTerminalSize(rows, cols) {
        try {
            // Try blessed program resize if available (cols, rows)
            if (screen.program && typeof screen.program.resize === 'function') {
                try { screen.program.resize(cols, rows); } catch (e) { /* ignore */ }
            }

            // Update screen properties as a fallback
            screen.rows = rows;
            screen.cols = cols;
            screen.width = cols;
            screen.height = rows;

            // Best-effort cross-platform resize:
            // - On Windows attempt via PowerShell RawUI
            // - On other platforms try xterm-compatible escape sequence
            try {
                if (!process.stdout.isTTY) {
                    // not a TTY, cannot resize
                } else if (process.platform === 'win32') {
                    try {
                        const psCmd = `powershell -NoProfile -Command "$host.UI.RawUI.WindowSize = New-Object System.Management.Automation.Host.Size(${cols},${rows}); $host.UI.RawUI.BufferSize = New-Object System.Management.Automation.Host.Size(${cols},${rows})"`;
                        execSync(psCmd, { stdio: 'ignore' });
                    } catch (e) { /* ignore */ }
                } else {
                    // many terminals (xterm, iTerm, some linux terminals) support this
                    try { process.stdout.write(`\x1b[8;${rows};${cols}t`); } catch (e) { /* ignore */ }
                    try { execSync(`resize -s ${cols} ${rows}`, { stdio: 'inherit' }); } catch (e) { /* ignore */ }
                }
            } catch (e) {
                /* swallow */
            }

            // Avoid rendering here to prevent potential resize -> render recursion
        } catch (err) {
            // unable to resize terminal programmatically in this environment
        }
    }

    // Enforce requested terminal size
    setTerminalSize(29, 97);

    // Reapply size if terminal is resized and periodically enforce it
    let _resizeScheduled = false;
    screen.on('resize', () => {
        if (_resizeScheduled) return;
        _resizeScheduled = true;
        setTimeout(() => { try { setTerminalSize(29, 97); } finally { _resizeScheduled = false; } }, 100);
    });
    const sizeEnforceTimer = setInterval(() => { setTerminalSize(29, 97); }, 1000);
    // Periodic screen refresh to ensure UI stays updated
    const refreshTimer = setInterval(() => { try { screen.render(); } catch (e) { /* ignore */ } }, 1500);

    // Load a playlist from a file path or a Spotify playlist URL
    async function loadPlaylistFromSource(source) {
        if (!source) throw new Error('No source provided');
        // remember where this playlist came from
        currentSource = source;
        // Spotify playlist URL
        if (source.startsWith('https://open.spotify.com/playlist/')) {
            const playlistInfo = await SpottyDL.getPlaylist(source);
            const tracks = playlistInfo.tracks || [];
            const mapped = [];
            for (const t of tracks) {
                const tr = await fetchSpotifyTrack(t, true);
                if (tr) mapped.push(tr);
            }
            return mapped;
        }

        // Otherwise treat as a local file containing track URLs
        const filePath = path.resolve(process.cwd(), source);
        if (!fs.existsSync(filePath)) throw new Error(`Playlist file not found: ${filePath}`);
        const content = fs.readFileSync(filePath, 'utf8');
        const urls = content
            .split('\n')
            .map(line => line.trim())
            .filter(line => line && line.startsWith('https://open.spotify.com/track/'))
            .map(line => {
                const match = line.match(/https:\/\/open\.spotify\.com\/track\/([a-zA-Z0-9]+)/);
                if (!match) return null;
                return `https://open.spotify.com/track/${match[1]}`;
            })
            .filter(Boolean);
        const mapped = [];
        for (const u of urls) {
            const tr = await fetchSpotifyTrack(u, false);
            if (tr) mapped.push(tr);
        }
        return mapped;
    }

    /** Persistent saved-playlists helpers **/
    function readSavedPlaylists() {
        try {
            if (!fs.existsSync(PLAYLISTS_FILE)) return [];
            const raw = fs.readFileSync(PLAYLISTS_FILE, 'utf8');
            const parsed = JSON.parse(raw || '[]');
            if (!Array.isArray(parsed)) return [];
            return parsed;
        } catch (e) {
            return [];
        }
    }

    function writeSavedPlaylists(list) {
        try {
            fs.writeFileSync(PLAYLISTS_FILE, JSON.stringify(list, null, 2), 'utf8');
            return true;
        } catch (e) {
            return false;
        }
    }

    function savePlaylistByName(name, source) {
        if (!name || !source) return false;
        const list = readSavedPlaylists();
        // overwrite if exists
        const idx = list.findIndex(p => p.name === name);
        const entry = { name, source };
        if (idx >= 0) list[idx] = entry; else list.push(entry);
        return writeSavedPlaylists(list);
    }

    function deleteSavedPlaylistByName(name) {
        if (!name) return false;
        const list = readSavedPlaylists();
        const filtered = list.filter(p => p.name !== name);
        return writeSavedPlaylists(filtered);
    }

    const albumArtBox = blessed.box({
        top: 0,
        left: 0,
        width: '40%',
        height: '70%',
        tags: false,
        border: { type: 'line' },
        style: { border: { fg: 'cyan' } },
        label: ' Album Art ',
    });
    const playlistBox = blessed.list({
        top: 0,
        left: '40%',
        width: '60%',
        height: '70%',
        keys: true,
        mouse: true,
        border: { type: 'line' },
        style: { selected: { bg: 'blue' } },
        label: ' Playlist ',
    });
    const songInfoBox = blessed.box({
        top: '70%',
        left: 0,
        width: '100%',
        height: '20%',
        tags: true,
        border: { type: 'line' },
        style: { border: { fg: 'magenta' } },
        label: ' Now Playing ',
    });
    const controlsBox = blessed.box({
        top: '90%',
        left: 0,
        width: '100%',
        height: '10%',
        tags: true,
    });

    // Function to update album art
    async function updateAlbumArt() {
        if (!playlist || playlist.length === 0) {
            albumArtBox.setContent('No album art');
            screen.render();
            return;
        }
        const idx = Math.max(0, Math.min(currentIndex, playlist.length - 1));
        const currentTrack = playlist[idx];
        if (!currentTrack || !currentTrack.albumArtUrl) {
            albumArtBox.setContent('No album art');
            screen.render();
            return;
        }
        const asciiArt = await getAsciiArt(currentTrack.albumArtUrl);
        albumArtBox.setContent(asciiArt);
        screen.render();
    }

    // Function to update volume
    async function setVolume(newVolume) {
        volume = Math.max(0, Math.min(100, newVolume)); // Clamp between 0 and 100
        try {
            await player.setProperty('volume', volume);
            updateUI();
        } catch (err) {
            console.error('Error setting volume:', err.message);
        }
    }

    // Initial album art & volume (guarded when empty playlist)
    await setVolume(volume);
    await updateAlbumArt();

    // Playlist contents
    playlistBox.setItems((playlist || []).map((t, i) => `${i === 0 ? '▶ ' : '   '}${t.title} - ${t.artist}`));

    // Initial controls display (only command-mode shown)
    controlsBox.setContent('Controls: {bold}:{/bold}=Command Mode  {bold}:h{/bold}=Help  Volume: ' + volume);

    screen.append(albumArtBox);
    screen.append(playlistBox);
    screen.append(songInfoBox);
    screen.append(controlsBox);

    playlistBox.focus();

    // If no playlist was loaded, show a simple startup menu prompting the user to load one
    if (!playlist || playlist.length === 0) {
        const menu = blessed.list({
            parent: screen,
            label: ' Load Playlist ',
            top: 'center',
            left: 'center',
            width: '50%',
            height: '40%',
            items: ['Load from file', 'Load from Spotify URL', 'Cancel'],
            keys: true,
            mouse: true,
            border: { type: 'line' },
            style: { selected: { bg: 'blue' } },
        });

        menu.on('select', async (it, idx) => {
            const choice = idx;
            menu.detach();
            screen.render();
            if (choice === 0) {
                // prompt for file
                const tb = blessed.textbox({ parent: screen, bottom: 0, left: 0, height: 3, width: '100%', inputOnFocus: true, label: ' Playlist File ', border: { type: 'line' }, style: { border: { fg: 'green' } } });
                tb.on('submit', async (val) => {
                    tb.detach();
                    const src = (val || '').trim();
                    if (!src) { playlistBox.focus(); return; }
                    try {
                        const newPl = await loadPlaylistFromSource(src);
                        if (newPl.length > 0) {
                            playlist = newPl;
                            await downloadTrack(playlist[0]);
                            playlistBox.setItems(playlist.map((t, i) => `${i === currentIndex ? (isPlaying ? '▶ ' : '⏸ ') : '   '}${t.title} - ${t.artist}`));
                            await playIndex(0);
                        }
                    } catch (e) {
                        const msg = blessed.message({ parent: screen });
                        msg.display(`Failed to load playlist: ${e.message}`, 2000, () => { playlistBox.focus(); });
                    }
                });
                tb.on('cancel', () => { tb.detach(); playlistBox.focus(); screen.render(); });
                tb.focus();
                screen.render();
            } else if (choice === 1) {
                const tb = blessed.textbox({ parent: screen, bottom: 0, left: 0, height: 3, width: '100%', inputOnFocus: true, label: ' Spotify Playlist URL ', border: { type: 'line' }, style: { border: { fg: 'green' } } });
                tb.on('submit', async (val) => {
                    tb.detach();
                    const src = (val || '').trim();
                    if (!src) { playlistBox.focus(); return; }
                    try {
                        const newPl = await loadPlaylistFromSource(src);
                        if (newPl.length > 0) {
                            playlist = newPl;
                            await downloadTrack(playlist[0]);
                            playlistBox.setItems(playlist.map((t, i) => `${i === currentIndex ? (isPlaying ? '▶ ' : '⏸ ') : '   '}${t.title} - ${t.artist}`));
                            await playIndex(0);
                        }
                    } catch (e) {
                        const msg = blessed.message({ parent: screen });
                        msg.display(`Failed to load playlist: ${e.message}`, 2000, () => { playlistBox.focus(); });
                    }
                });
                tb.on('cancel', () => { tb.detach(); playlistBox.focus(); screen.render(); });
                tb.focus();
                screen.render();
            } else {
                // cancel, leave empty playlist and focus
                playlistBox.focus();
                screen.render();
            }
        });

        // add key to open saved playlists menu
        menu.key(['S'], async () => {
            menu.detach();
            // show saved playlists
            const saved = readSavedPlaylists();
            const items = saved.length ? saved.map(p => `${p.name} - ${p.source}`) : ['(no saved playlists)'];
            const sm = blessed.list({ parent: screen, label: ' Saved Playlists ', top: 'center', left: 'center', width: '60%', height: '50%', items, keys: true, mouse: true, border: { type: 'line' }, style: { selected: { bg: 'blue' } } });
            sm.on('select', async (_it, sidx) => {
                if (!saved[sidx]) { sm.detach(); menu.focus(); screen.render(); return; }
                const src = saved[sidx].source;
                sm.detach();
                try {
                    const newPl = await loadPlaylistFromSource(src);
                    if (newPl.length > 0) {
                        playlist = newPl;
                        await downloadTrack(playlist[0]);
                        playlistBox.setItems(playlist.map((t, i) => `${i === currentIndex ? (isPlaying ? '▶ ' : '⏸ ') : '   '}${t.title} - ${t.artist}`));
                        await playIndex(0);
                    }
                } catch (e) {
                    const msg = blessed.message({ parent: screen });
                    msg.display(`Failed to load playlist: ${e.message}`, 2000, () => { playlistBox.focus(); });
                }
            });
            sm.key(['escape', 'q'], () => { sm.detach(); menu.focus(); screen.render(); });
            sm.focus();
            screen.render();
        });

        menu.key(['escape', 'q'], () => { menu.detach(); playlistBox.focus(); screen.render(); });
        menu.focus();
        screen.render();
    }

    // Playback position state
    let lastPos = 0;

    // Function to download the next track in the queue
    async function downloadNextTrack(currentIdx) {
        const nextIdx = (currentIdx + 1) % playlist.length; // Loop back to 0 if at end
        const nextTrack = playlist[nextIdx];
        if (nextTrack && !fs.existsSync(nextTrack.file)) {
            await downloadTrack(nextTrack);
        }
    }

    // Function to handle track completion
    function onTrackEnd() {
        if (lastPlayedFile && fs.existsSync(lastPlayedFile)) {
            deleteTrackFile(lastPlayedFile);
        }
    }

    // Listen for MPV end-file event
    player.on('stopped', () => {
        if (isPlaying) {
            onTrackEnd();
            nextTrack(); // Auto-advance to next track
        }
    });

    async function playIndex(idx) {
        if (idx < 0) idx = playlist.length - 1;
        if (idx >= playlist.length) idx = 0;

        // Delete the previous track file if it exists
        if (lastPlayedFile && fs.existsSync(lastPlayedFile)) {
            deleteTrackFile(lastPlayedFile);
        }

        currentIndex = idx;
        const track = playlist[currentIndex];

        try {
            // Ensure the track is downloaded
            if (!fs.existsSync(track.file)) {
                await downloadTrack(track);
            }

            if (typeof player.load === 'function') {
                await player.load(track.file);
            }
            if (typeof player.play === 'function') {
                try { await player.play(); } catch (_) { /* ignore */ }
            }
            isPlaying = true;
            lastPlayedFile = track.file; // Track the current file for deletion
            playlistBox.select(currentIndex);

            // Start downloading the next track
            await downloadNextTrack(currentIndex);

            // Update album art
            await updateAlbumArt();

            // Reapply volume
            await setVolume(volume);

            updateUI();
        } catch (e) {
            console.error('Player error:', e);
            nextTrack(); // Skip to next track on error
        }
    }

    async function togglePlay() {
        try {
            const paused = await player.getProperty('pause');
            if (paused) {
                await player.play();
                isPlaying = true;
                await downloadNextTrack(currentIndex); // Download next track on resume
            } else {
                await player.pause();
                isPlaying = false;
            }
            updateUI();
        } catch (e) {
            // ignore
        }
    }

    async function nextTrack() {
        await playIndex(currentIndex + 1);
    }

    async function prevTrack() {
        await playIndex(currentIndex - 1);
    }

    function updateUI() {
        // Handle empty playlist gracefully
        if (!playlist || playlist.length === 0) {
            playlistBox.setItems([]);
            songInfoBox.setContent('{bold}No playlist loaded{/bold}');
            controlsBox.setContent('Controls: {bold}:{/bold}=Command Mode  {bold}:h{/bold}=Help  Volume: ' + volume);
            screen.render();
            return;
        }

        playlistBox.setItems(playlist.map((t, i) => `${i === currentIndex ? (isPlaying ? '▶ ' : '⏸ ') : '   '}${t.title} - ${t.artist}`));
        const cur = playlist[currentIndex] || playlist[0];
        const durSeconds = (cur && cur.duration) || 0;
        const pos = lastPos || 0;

        const barWidth = 48;
        let bar = '';
        if (durSeconds > 0) {
            const filled = Math.max(0, Math.min(barWidth, Math.round((pos / durSeconds) * barWidth)));
            bar = '[' + '='.repeat(filled) + ' '.repeat(barWidth - filled) + ']';
        } else {
            bar = '[' + ' '.repeat(barWidth) + ']';
        }

        const posStr = durSeconds > 0 ? `${formatDuration(pos)} / ${formatDuration(durSeconds)}` : `${formatDuration(pos)} / --:--`;

        songInfoBox.setContent(`{bold}${cur.title}{/bold} - ${cur.artist}\n${bar} ${posStr}`);
        controlsBox.setContent('Controls: {bold}:{/bold}=Command Mode  {bold}:h{/bold}=Help  Volume: ' + volume);
        screen.render();
    }

    // Show a help modal explaining vim-like commands and other controls
    function showHelp() {
        const helpText = [
            'Press {bold}:{/bold} then type commands and Enter',
            '',
            '{bold}:h{/bold} - Show this help',
            '{bold}:q{/bold} - Quit',
            '{bold}:n{/bold} - Next track',
            '{bold}:p{/bold} - Previous track',
            '{bold}:s{/bold} - Toggle play/pause',
            '{bold}:load <file|spotify_playlist_url>{/bold} - Load playlist from file or Spotify URL',
            '{bold}:vol <0-100>{/bold} - Set volume to value',
        ].join('\n');

        const helpBox = blessed.box({
            parent: screen,
            top: 'center',
            left: 'center',
            width: '60%',
            height: '50%',
            label: ' Help ',
            tags: true,
            border: { type: 'line' },
            style: { border: { fg: 'yellow' }, bg: 'black' },
            content: helpText,
            keys: true,
            mouse: true,
        });

        // Close help on key press
        helpBox.key(['escape', 'enter', 'q'], () => {
            helpBox.detach();
            screen.render();
            playlistBox.focus();
        });

        helpBox.focus();
        screen.render();
    }

    // Enter command mode (vim-like) when user presses ':'
    function enterCommandMode() {
        const cmdBox = blessed.textbox({
            parent: screen,
            bottom: 0,
            left: 0,
            height: 3,
            width: '100%',
            inputOnFocus: true,
            keys: true,
            mouse: true,
            border: { type: 'line' },
            style: { border: { fg: 'green' } },
            label: ' : ',
        });

        cmdBox.on('submit', async (value) => {
            const cmd = (value || '').trim();
            // Basic commands
            if (cmd === 'h' || cmd === ':h' || cmd === 'help') {
                cmdBox.detach();
                showHelp();
                return;
            }
            if (cmd === 'q' || cmd === ':q') {
                cmdBox.detach();
                // trigger quit
                await quitApp();
                return;
            }
            if (cmd === 'n' || cmd === ':n') {
                cmdBox.detach();
                await nextTrack();
                playlistBox.focus();
                return;
            }
            if ((cmd.startsWith('load ') || cmd.startsWith(':load ')) ) {
                const parts = cmd.replace(/^:/, '').split(/\s+/, 2);
                const source = parts[1];
                cmdBox.detach();
                try {
                    const newPlaylist = await loadPlaylistFromSource(source);
                    if (newPlaylist.length === 0) throw new Error('No tracks in new playlist');
                    playlist = newPlaylist;
                    // ensure first track downloaded
                    await downloadTrack(playlist[0]);
                    playlistBox.setItems(playlist.map((t, i) => `${i === currentIndex ? (isPlaying ? '▶ ' : '⏸ ') : '   '}${t.title} - ${t.artist}`));
                    await playIndex(0);
                } catch (e) {
                    const msg = blessed.message({ parent: screen });
                    msg.display(`Failed to load playlist: ${e.message}`, 2000, () => { playlistBox.focus(); });
                }
                return;
            }
            // Save current playlist source under a name
            if (cmd.startsWith('save ') || cmd.startsWith(':save ')) {
                const parts = cmd.replace(/^:/, '').split(/\s+/, 2);
                const name = (parts[1] || '').trim();
                cmdBox.detach();
                if (!name) {
                    const msg = blessed.message({ parent: screen });
                    msg.display('Usage: :save <name>', 1500, () => { playlistBox.focus(); });
                    return;
                }
                const src = currentSource || '';
                if (!src) {
                    const msg = blessed.message({ parent: screen });
                    msg.display('No current playlist source to save', 1500, () => { playlistBox.focus(); });
                    return;
                }
                const ok = savePlaylistByName(name, src);
                const msg = blessed.message({ parent: screen });
                if (ok) msg.display(`Saved playlist '${name}'`, 1500, () => { playlistBox.focus(); }); else msg.display('Failed to save playlist', 1500, () => { playlistBox.focus(); });
                return;
            }

            // List saved playlists
            if (cmd === 'playlists' || cmd === ':playlists') {
                cmdBox.detach();
                const saved = readSavedPlaylists();
                const items = saved.length ? saved.map(p => `${p.name} - ${p.source}`) : ['(no saved playlists)'];
                const sm = blessed.list({ parent: screen, label: ' Saved Playlists ', top: 'center', left: 'center', width: '60%', height: '50%', items, keys: true, mouse: true, border: { type: 'line' }, style: { selected: { bg: 'blue' } } });
                sm.on('select', async (_it, sidx) => {
                    if (!saved[sidx]) { sm.detach(); playlistBox.focus(); screen.render(); return; }
                    const src = saved[sidx].source;
                    sm.detach();
                    try {
                        const newPl = await loadPlaylistFromSource(src);
                        if (newPl.length > 0) {
                            playlist = newPl;
                            await downloadTrack(playlist[0]);
                            playlistBox.setItems(playlist.map((t, i) => `${i === currentIndex ? (isPlaying ? '▶ ' : '⏸ ') : '   '}${t.title} - ${t.artist}`));
                            await playIndex(0);
                        }
                    } catch (e) {
                        const msg = blessed.message({ parent: screen });
                        msg.display(`Failed to load playlist: ${e.message}`, 2000, () => { playlistBox.focus(); });
                    }
                });
                sm.key(['escape', 'q'], () => { sm.detach(); playlistBox.focus(); screen.render(); });
                sm.focus();
                screen.render();
                return;
            }

            // Delete a saved playlist
            if (cmd.startsWith('delplaylist ') || cmd.startsWith(':delplaylist ')) {
                const parts = cmd.replace(/^:/, '').split(/\s+/, 2);
                const name = (parts[1] || '').trim();
                cmdBox.detach();
                if (!name) {
                    const msg = blessed.message({ parent: screen });
                    msg.display('Usage: :delplaylist <name>', 1500, () => { playlistBox.focus(); });
                    return;
                }
                const ok = deleteSavedPlaylistByName(name);
                const msg = blessed.message({ parent: screen });
                if (ok) msg.display(`Deleted playlist '${name}'`, 1500, () => { playlistBox.focus(); }); else msg.display('Failed to delete playlist', 1500, () => { playlistBox.focus(); });
                return;
            }
            if (cmd === 's' || cmd === ':s') {
                cmdBox.detach();
                await togglePlay();
                playlistBox.focus();
                return;
            }
            if (cmd === 'p' || cmd === ':p') {
                cmdBox.detach();
                await prevTrack();
                playlistBox.focus();
                return;
            }
            if (cmd.startsWith('vol') || cmd.startsWith(':vol')) {
                // allow :vol 30 or vol 30
                const parts = cmd.replace(/^:/, '').split(/\s+/);
                const val = parseInt(parts[1], 10);
                if (!Number.isNaN(val)) {
                    await setVolume(val);
                }
                cmdBox.detach();
                playlistBox.focus();
                return;
            }


            cmdBox.detach();
            playlistBox.focus();
            return;
        });

        cmdBox.on('cancel', () => {
            cmdBox.detach();
            playlistBox.focus();
            screen.render();
        });

        cmdBox.focus();
        screen.render();
    }

    function formatDuration(sec) {
        const s = Math.floor(sec % 60).toString().padStart(2, '0');
        const m = Math.floor((sec / 60) % 60).toString();
        return `${m}:${s}`;
    }

    // Periodically update position
    const posTimer = setInterval(async () => {
        try {
            if (!playlist || playlist.length === 0) {
                // Nothing to track yet
                return;
            }

            let pos;
            if (typeof player.getTimePosition === 'function') {
                pos = await player.getTimePosition();
            } else if (typeof player.getProperty === 'function') {
                try { pos = await player.getProperty('time-pos'); } catch (_) { /* ignore */ }
            }
            if (typeof pos === 'number' && !Number.isNaN(pos)) {
                lastPos = pos;
            } else {
                if (isPlaying) {
                    lastPos = lastPos + 0.8;
                }
            }
            const cur = playlist[currentIndex] || playlist[0];
            const dur = (cur && cur.duration) || (typeof player.getDuration === 'function' ? await player.getDuration().catch(() => 0) : 0);
            if (dur && lastPos > dur) {
                lastPos = dur;
                onTrackEnd(); // Handle track completion
                await nextTrack();
            }
            updateUI();
        } catch (e) {
            // ignore
        }
    }, 800);

    // Only bind ':' to enter command mode; other single-key bindings removed for modal commands
    screen.key([':'], () => { enterCommandMode(); });

    // Centralized quit function used by command mode
    async function quitApp() {
        clearInterval(posTimer);
        clearInterval(sizeEnforceTimer);
        clearInterval(refreshTimer);
        if (lastPlayedFile && fs.existsSync(lastPlayedFile)) {
            deleteTrackFile(lastPlayedFile);
        }
        try { await player.quit(); } catch (e) {}

        // Clean up music directory (remove all downloaded tracks)
        try {
            if (fs.existsSync(musicDir)) {
                const entries = fs.readdirSync(musicDir);
                for (const ent of entries) {
                    const p = path.join(musicDir, ent);
                    try { fs.rmSync(p, { recursive: true, force: true }); } catch (e) { /* ignore */ }
                }
            }
        } catch (e) { /* ignore */ }

        // Clean up temp directory
        if (fs.existsSync(tempDir)) {
            try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch (e) { /* ignore */ }
        }
        return process.exit(0);
    }

    playlistBox.on('select', async (item, idx) => { await playIndex(idx); });

    // Start playing first track
    setTimeout(async () => {
        await playIndex(0);
    }, 1000);
}

main().catch(err => {
    console.error('Error launching UI:', err);
    process.exit(1);
});