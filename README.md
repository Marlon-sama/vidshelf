# VidShelf

A small self-hosted web app for a folder full of random videos. Point it at one or more folders and you get:

- a **thumbnail grid** with hover-scrub previews (move the mouse across a thumbnail to skim through the video)
- **in-browser playback**. MP4/WebM/MKV/MOV play directly. AVI, WMV, FLV, MPEG-2, XviD, AC3/DTS audio and other formats are **converted live** with ffmpeg
- **folders**: the *Folders* tab in the sidebar lists every folder it found, as a tree with video counts. Untick a folder to hide its videos (and its subfolders) from the grid, search, tags and *Surprise me*; click a folder name to browse only that folder
- **uploads** from the browser into any of your folders, with progress and automatic resume after a dropped connection
- **20 color themes**, dark and light: Catppuccin, Dracula, Everforest, GitHub, Gruvbox, Material, Monokai Pro, Nord, One Dark, Rosé Pine, Solarized, Tokyo Night (your picture at the top right → *Color theme*, saved per browser)
- **login page** with your own username and password
- **tags**: add them in the player or tag many videos at once, then filter, rename, merge or delete them in the sidebar
- **filters** for length, resolution, orientation, aspect ratio, format, codecs, file size, dates and watch status, with live counts
- **search** across file names, folders and tags, with a few operators (see below)
- **Surprise me**: plays a random video from whatever you're currently filtering
- watch counts, a "not watched yet" dot, sorting (newest, name, length, size, most watched, shuffle…)
- automatic rescans. Tags **survive renames and moves** because files are matched by a content fingerprint

VidShelf only touches your video files when you **upload, rename or delete** something yourself. Mount a folder with `:ro` to rule that out completely. Everything else it creates (an SQLite database plus thumbnails) goes into its data folder.

No libraries to install: it only needs Python 3.9+ and ffmpeg.

---

## Run it

### Option A: Docker Compose with the prebuilt image (recommended)

GitHub builds a fresh image (`ghcr.io/marlon-sama/vidshelf`) every time code is pushed to `main`, for both normal x86 servers and ARM boxes like a Raspberry Pi.

1. On your server, put `docker-compose.yml` in a folder, for example `~/vidshelf`. That file is all you need there.
2. In it, change `/srv/videos` to your video folder. Add one line per folder if you have several (see below).
3. Start it:
   ```sh
   docker compose up -d
   ```
4. Open `http://your-server:8642`.

**Several folders:** add a line for each under `volumes:`. The name after `/media/` is what you see in VidShelf. Nothing else needs to be set.
```yaml
      - /srv/videos:/media/Videos
      - /mnt/disk2/clips:/media/Clips
      - /home/me/phone:/media/Phone:ro    # read-only
```
Run `docker compose up -d` after changing them. You can rename or rearrange these later: videos are recognized by their content, so they keep their tags. Folders you had hidden need to be hidden again if their name changes.

**Updating:**
```sh
docker compose pull && docker compose up -d
```
Your tags, hidden folders and thumbnails are kept, because they live in `./vidshelf-data`.

To update automatically every night at 4:00, add this with `crontab -e`:
```
0 4 * * * cd ~/vidshelf && docker compose pull -q && docker compose up -d
```

To run a fixed version instead of the newest, push a tag like `v1.1.0` and use `image: ghcr.io/marlon-sama/vidshelf:1.1.0`.

If `docker compose pull` says *unauthorized* or *denied*, the image is private. Either make it public (GitHub → your profile → *Packages* → *vidshelf* → *Package settings* → *Change visibility*), or log in once on the server with `docker login ghcr.io -u marlon-sama`, using a token with the `read:packages` scope as the password.

To build the image yourself instead, uncomment `build: .` in `docker-compose.yml`, comment out `image:`, and run `docker compose up -d --build` in a full copy of this repository.

### Option B: plain Python

```sh
sudo apt install ffmpeg python3          # Debian/Ubuntu
python3 vidshelf.py --media /srv/videos --data ~/vidshelf-data
```

To run it as a service, see `vidshelf.service` (a systemd unit).

The first scan starts right away. Videos appear immediately, and thumbnails fill in as they're generated (roughly 1–3 seconds per video with the default 2 workers).

## Options

| Flag | Env var | Default | |
|---|---|---|---|
| `--media DIR` (repeatable) | `VIDSHELF_MEDIA` (`:`-separated) | required | Folders to index (subfolders included) |
| `--data DIR` | `VIDSHELF_DATA` | `./vidshelf-data` | Database + thumbnails |
| `--port` | `VIDSHELF_PORT` | `8642` | |
| `--host` | `VIDSHELF_HOST` | `0.0.0.0` | Use `127.0.0.1` behind a reverse proxy |
| `--password` | `VIDSHELF_PASSWORD` | none | Set the login password here instead of in the browser |
| `--user` | `VIDSHELF_USER` | `admin` | Username that goes with `--password` |
| `--no-login` | `VIDSHELF_NO_LOGIN=1` | off | Turn the login off, for example when your reverse proxy handles it |
| `--reset-login` | | | Forget the stored login, then exit |
| `--workers` | `VIDSHELF_WORKERS` | `2` | Parallel thumbnail jobs |
| `--rescan-minutes` | `VIDSHELF_RESCAN_MINUTES` | `30` | `0` = only at startup and when you click rescan |
| `--no-sprites` | `VIDSHELF_NO_SPRITES=1` | off | Skip hover previews (faster first scan) |
| `--follow-symlinks` | `VIDSHELF_FOLLOW_SYMLINKS=1` | off | |
| `--preset` / `--crf` | `VIDSHELF_PRESET` / `VIDSHELF_CRF` | `veryfast` / `23` | x264 settings for live conversion |
| `--max-dim` | `VIDSHELF_MAX_DIM` | `1920` | Downscale converted video to this long side |
| `-v` | | | Verbose logging |

## Login

The first time you open VidShelf, it asks you to create a username and password. **Do this right after starting it**: until then, whoever opens the page first can create the account. There is one account; each device stays logged in for 30 days.

Click your picture at the top right for the account page. There you can upload a picture, change your username or password, pick a color theme and log out. Changing the login signs out all other devices. After 8 wrong passwords, that address has to wait up to 5 minutes. (Behind a reverse proxy, all visitors count as one address.)

**Forgot the password?** Reset it on the server, then open the page and create a new account. Your tags stay:
```sh
docker compose exec vidshelf python3 /app/vidshelf.py --reset-login
```

If you set `VIDSHELF_PASSWORD`, there is no setup page: you log in with that password and the username from `VIDSHELF_USER` (default `admin`).

## Uploading

Click **Upload** or drop videos anywhere on the page, choose a folder (and a new subfolder in it, if you like) and start. Click **Continue in background** to keep browsing: a progress card at the top right shows how it's going. Keep the tab open until it's done. If a file with that name already exists, the new one is saved as `name (1).mp4`.

VidShelf needs write access to the folder. With Docker, the video folder line in `docker-compose.yml` must not end in `:ro`. Add `:ro` if you want to block uploads. New files get the same owner as the folder they're in.

Videos are sent in pieces of 8 MB. Behind nginx, allow that with `client_max_body_size 10m;`.

## Search syntax

| Query | Finds |
|---|---|
| `beach` | name, folder path or a tag contains "beach" |
| `#cats` or `tag:cats` | has the tag `cats` |
| `-word`, `-#tag` | excludes |
| `folder:holiday/2019` | inside that folder (at any depth) |
| `dur>10m`, `dur<30s`, `dur:5m-20m` | by length |
| `size>1g`, `size:100m-500m` | by file size |
| `res:4k`, `res>=1080p`, `res:720p,sd` | by resolution (`sd`, `720p`, `1080p`, `1440p`, `4k`) |
| `shape:portrait` | `landscape`, `portrait` or `square` |
| `ratio:16:9`, `ratio:2.39:1` | by aspect ratio, within about 3% |
| `format:mp4,mkv` | by file extension |
| `codec:h264`, `audio:aac`, `audio:none` | by video or audio codec, or no sound |
| `added:7d` | added to VidShelf in the last 7 days (`h`, `d`, `w`, `m`, `y`) |
| `date:2024`, `date>2024-06-15`, `date:2024-01-01..2024-03-31` | by file date |
| `is:untagged`, `is:new`, `is:watched`, `is:broken` | status filters |
| `"two words"` | exact phrase |

The **Filters** button in the search box writes these for you. Commas mean "any of these"; separate terms combine with AND. Click a tag in the sidebar to add it to the search; Shift-click excludes it. The search and sort settings are kept in the URL, so you can bookmark them.

**Keyboard:** `/` search · `r` random · in the player: `←`/`→` ±10 s (Shift for ±60 s), `space` or `k` play/pause, `9`/`0` volume, `m` mute, `<`/`>` speed, `,`/`.` one frame back/forward, `l` loop, `n`/`p` next/previous, `f` fullscreen, `t` add tag, `Esc` close. Double-click for fullscreen. On touch screens, double-tap the left or right side to skip 10 s.

**Right-click** a video (or long-press on a phone) to play, download, copy a link, tag, mark as watched, rename, delete or jump to its folder. With several videos selected, the menu applies to all of them. The video in the player has its own menu. Shift + right-click opens the browser's normal menu.

**Selecting:** drag a box across the grid with the mouse, or use **Select** and Shift-click. Ctrl/⌘ while dragging adds to the selection. `Delete` deletes the selected videos, `F2` renames a single one, `Esc` clears the selection.

**Tags** can be renamed or deleted in the *Tags* tab (right-click, or ⋯). Renaming a tag to one that already exists merges the two.

**Folders** can be renamed in the *Folders* tab (right-click, or ⋯). Videos keep their tags, and hidden folders stay hidden. Names of mounted folders come from `docker-compose.yml`.

**Renaming** keeps the file extension and the tags, and never overwrites another file. **Deleting** asks first, then removes the file from the disk for good: there is no trash folder.

**Tagging many at once:** click **Select** (or Ctrl/⌘-click a thumbnail), Shift-click to select a range, type tags in the bar at the bottom and click **Add tag**.

Tags are lowercase; spaces become `-`; commas separate several tags.

## Notes

- **Playback.** Files the browser can play are served directly, with full seeking. Other files are converted live to H.264/AAC, and jumping to another position takes a moment, because the server restarts the conversion there. If a file *looks* playable but shows a black picture or has no sound (for example HEVC on some browsers, or AC3 audio inside MP4), choose **Not playing right? Convert live** from the ⋯ menu below the video. Live conversion uses CPU; H.264 video in an odd container (AVI, TS, MKV with AC3) is only remuxed, which costs very little.
- **Safari/iPhone** need byte-range support for video, so live conversion doesn't play there. Direct-playable files work fine.
- **Hidden folders** are stored on the server, so they apply on every device. Hidden videos are not deleted or forgotten: tick the folder again, or click *Show all*, and they're back with their tags. The status line shows how many videos are hidden.
- **Missing files.** Deleted or unmounted files are hidden, not forgotten: if they come back, their tags come back too.
- **Behind a reverse proxy** (nginx, Caddy, Traefik): proxy everything to port 8642, and turn off response buffering for `/stream/` (nginx: `proxy_buffering off;`). Use HTTPS if it's reachable from the internet, and pass `X-Forwarded-Proto` so the login cookie is marked secure (Caddy and Traefik do this by default; nginx: `proxy_set_header X-Forwarded-Proto $scheme;`).
- **Backup:** the only thing worth backing up is `vidshelf.db` in the data folder. Thumbnails can always be regenerated.
- **Start fresh:** stop the app and delete the data folder.
