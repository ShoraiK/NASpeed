# Changelog

Notable changes in each NASpeed version, newest first. Every 0.x version is a beta.

Each section opens with a one-line summary that the package build copies into the App Center release note, so keep that line plain text and no longer than 300 characters. The release workflow adds the whole section to the GitHub release notes, which turn every line break into a visible one, so write each paragraph and bullet on a single line.

## 1.3.4

Moves upgrade web UI refresh from the Debian post-install script to service startup, adds dynamic Ping stability bars, tightens scheduler and network guards, improves HTTP/API hygiene, and fixes UI edge cases.

- Moved idempotent `webui.bz2` upgrade synchronization into `src/naspeed/webui_sync.py` (`refresh-webui` subcommand launched via `ExecStartPre=-+` in `packaging/init.d/naspeed.service`), leaving `DEBIAN/postinst` with only `systemctl` commands and strengthening static checks in `tools/build.py` and `tests/test_build.py`.
- Updated `drawPing` in `webui/charts.js` to render all samples dynamically during Ping stability tests (20/40/75 samples) instead of capping at 12 bars.
- Preserved specific save-error messages (such as unaccepted notice errors on scheduled tests) by running `onError` after `syncSettings()` in `webui/settings.js`.
- Scoped scheduler next-run recomputation in `src/naspeed/engine/scheduler.py` to schedule-related settings only, and enforced privacy-notice consent when changing `default_provider` while the scheduler inherits it.
- Hardened anti-loopback checks against IPv4-mapped IPv6 addresses (`::ffff:127.0.0.1`, `::ffff:0.0.0.0`, `::ffff:224.0.0.1`) in `src/naspeed/engine/sla.py` and `src/naspeed/engine/netinfo.py`, and honored `source_ip` on outbound webhook delivery.
- Handled malformed `Origin` headers cleanly without HTTP 500 errors, added `Allow` headers on API and static HTTP 405 responses, and passed oversized pre-body auth rejections through `_finish()` to preserve `Cache-Control: no-store` and CORS headers.
- Fixed the `R` keyboard shortcut to respect disabled action state, preserved `provider_name` on ping-only share cards, and cleared stale export notices when leaving History during an in-flight CSV or JSON export.

## 1.3.3

Fixes responsive UI, dialog, and localization issues across Test, History, Monitor, Settings, and modals, prevents Test clipping in 1180x680 and embedded TOS views, and refreshes the README screenshots with Monitor views.

- Reordered `.h-table` before `#h-trends` in `webui/index.html` so the history bar chart and *Median by provider* share the same row above Trends, arranged History filters in a compact 2x2 grid with column spacing in `.h-table`, and kept `.h-list-head` column headers single-line.
- Stacked `.t-server` vertically, compacted embedded and pinned `#status-actions` layouts so the Test board fits 1180x680 without clipping, offset `#gate` below the 40 px TOS bar, matched empty mobile Latency tile height, and fitted the top nav on narrow screens.
- Fixed M-Lab privacy notice title and body lookups in `openNotice()`, resolved dialog body and mobile header/table clipping in *Compare measurements* and *Compare providers*, prevented `.switch` shrinking on narrow screens, anchored Settings' M-Lab switch below provider descriptions, and added text truncation and SVG `<clipPath>` bounds to share cards.
- Replaced dangling middot separators on wrapped `.facts` lines with clipped CSS separators, balanced *Monthly budget* and capped *Source IP* width in Monitor, translated NIC duplex labels across all six languages, expanded UI regression tests, and refreshed the README screenshots.

## 1.3.2

Removes the opaque full-canvas background from the SVG application icon while keeping it legible on both light and dark backgrounds, and adds an automated transparency check.

- Removed the full-canvas opaque background `<rect>` from `packaging/images/icons/naspeed.svg` and `webui/favicon.svg` (keeping `viewBox="0 0 64 64"` and the existing RJ45 port and LED artwork) and styled the port silhouette with `fill="#0e1410"` and a `stroke="#f5f7f3"` outline so it remains crisp on both light and dark surfaces.
- Added a `viewBox` and transparent-background guard to `_read_icon()` in `tools/build.py` and matching regression tests in `tests/test_build.py` to prevent opaque full-canvas SVG icons from regressing.

## 1.3.1

Improves uninstall clean-up to remove all residual configuration and runtime data while continuing to preserve settings and history across updates.

- Updated `DEBIAN/prerm` and `DEBIAN/postrm` so uninstalling (`remove` or `purge`) removes `data/` (`settings.json`, `history.json`, temporary and corrupt files), `logs/`, `run/`, `webui/`, `.webui.*`, and `/var/api/naspeed.sock`, deletes an empty non-symlink `/usr/local/naspeed` directory, and resets failed systemd unit state while keeping updates (`upgrade`, `failed-upgrade`, `abort-upgrade`) and `deconfigure` non-destructive.
- Updated `README.md` runtime lifecycle table and uninstall documentation to match full uninstall cleanup and guide users to export CSV or JSON history backups beforehand.
- Expanded `tests/test_build.py` uninstall lifecycle coverage for full cleanup, symlink safety, empty install directory removal, and upgrade preservation.

## 1.3.0

Adds Monitor view (scheduled tests, SLA alerts, NIC diagnostics), LAN test, TCP_INFO, Bufferbloat, M-Lab server Mbps, custom LibreSpeed, partial modes, comparison, history filters/trends, inline notes, JSON backup, share card, and keyboard shortcuts.

### Monitor view: NAS automation, SLA alerts, LAN test and network diagnostics

- Added a dedicated Monitor tab (`#view-monitor`) grouping background scheduled tests (`engine/scheduler.py`), SLA thresholds & webhook alerts (`engine/sla.py`), and NIC/source-IP diagnostics (`engine/netinfo.py`) in a balanced layout while keeping Settings focused.
- Scheduled speed tests support configurable intervals, optional pinned server (`schedule_server`), a monthly traffic cap (`schedule_monthly_budget_gb`), and automatic deferral when NAS CPU or network throughput is busy (`GET /api/schedule`).
- Added contracted SLA minimum speed and latency thresholds with dotted reference lines in History, evaluation per completed test, and opt-in webhook alerts (`generic`, `discord`, `slack`, `ntfy`, `gotify`, `telegram`) including SSRF-hardened delivery, privacy notice, and `POST /api/webhook/test`.
- Added a direct client-to-NAS local network speed test (`webui/lan.js`, `GET /api/lan/ping`, `GET /api/lan/down`, `POST /api/lan/up`) accessible from both Test and Monitor (`#mon-lan-open`), with parallel 4 MB HTTP streams and pre-body authorization/size guards (`httpd.py`).
- Added Linux NIC link diagnostics (`GET /api/network`) reporting link speed, duplex, MTU, error deltas, and bottleneck warnings (`nic_100m`, `nic_half_duplex`, `nic_link_cap`, `nic_errors`), plus outbound source IP binding (`source_ip` setting and `--source-ip` CLI flag).

### Engine and providers

- Added Linux kernel `TCP_INFO` telemetry (`retrans`, `segs_out`, `retrans_pct`, `bytes_acked`, `bytes_received`, `rtt_ms`, `min_rtt_ms`) aggregated safely across multi-process workers.
- Added P95 latency percentiles (`ping.p95` and per-direction `latency_p95`) and automatic Bufferbloat grading (`A+` to `F`) with color-coded score pills across Test, History, Compare, and shareable cards.
- Recorded server-measured M-Lab NDT7 throughput (`server_mbps`, `server_bytes`, `server_retrans_bytes`) from NDT7 control frames alongside client counters.
- Added custom self-hosted LibreSpeed server support (`custom_librespeed_servers` in Settings), selectable alongside or independently from the public catalogue.
- Added partial measurement modes (`full`, `download`, `ping` latency stability) in Settings and the CLI (`--mode`), plus sequential multi-provider comparison (`POST /api/compare/start` and Compare dialog).
- Hardened concurrency, caching, pinned delivery and lifecycle reliability across engine threads, webhooks, LibreSpeed `source_ip`, storage revisions, HTTP LAN slot guards, and frontend state synchronization.

### History analytics, notes, backup and UX

- Added combined History filters by date range (`24h`, `7d`, `30d`, all), run trigger (`manual`, `scheduled`, all), provider, and server, plus an interactive hourly/weekday median Trends chart (`webui/charts.js`, `webui/format.js`) with scaled Y/X axes, slot tracks, legend, and pointer/touch/keyboard slot readouts.
- Added side-by-side 2-measurement comparison (`#dlg-hist-compare`) with metric deltas and overlaid download traces.
- Added inline editable result notes (`POST /api/history/note`, up to 140 characters) with summary badges and a `note` CSV column, plus full JSON history backup export and merge/replace import (`POST /api/history/import`).
- Added client-side shareable SVG/PNG result cards (`#dlg-share`) with public IP and ISP omitted by default without watermarks and properly aligned action link buttons, plus a structured Bufferbloat grade/delta chip inside the Latency tile.
- Added automatic initial UI language detection from the browser (`navigator.languages`/`navigator.language` with saved NAS settings priority), keyboard shortcuts (`1`/`2`/`3`/`4` views, `R` start/stop on Test), responsive layout fixes for narrow/compact windows, vertically centered `<select>`/button controls, and pure-CSS accordion/dialog transitions with zero NAS CPU overhead.

## 1.1.1

Packaging metadata and documentation update for TerraMaster App Center compliance, clarifying non-administrator access, resource requirements, support channels, and package inspectability.

### Documentation

- Clarified non-administrator TOS session access, system resource requirements, inspectable Python zipapp packaging (`bin/naspeed`), and GitHub support channels in `README.md`.

## 1.1.0

Major UX, performance and hardening release: modular web interface, live phase progress and copyable summaries, automatic Gbps units, hardened HTTP server with bounded concurrency, durable directory fsync and cgroup-aware TLS worker limits.

- Modularized the web interface into focused static modules (`format.js`, `api.js`, `charts.js`, `history.js`, `settings.js`, `app.js`) with modern ES6 syntax, unified dark-theme detection, cached chart bounds without forced reflows, lazy history thumbnails via `IntersectionObserver`, cached provider medians and selective settings updates.
- Added live progress percentage, estimated time remaining and active-phase highlights on the Test board, copy-summary buttons in both the status tile and history rows, a *Back to latest* control with compact stacking when pinned, automatic `Mbps`/`Gbps` unit switching and measured-byte columns in CSV exports.
- Improved History and Settings UX: hidden chart cursor when nothing is selected, selected-bar context with a *Show medians* reset, clickable provider-median filtering with a *Clear filter* chip, clean Export/Download CSV button swap, confirmation before trimming history when lowering the limit, and server-picker reload/retry controls.
- Hardened the built-in HTTP server (`httpd.py`) with bounded worker concurrency (`503` when saturated), strict `Content-Length` and chunked transfer limits, exact body reads and JSON `405` responses; added POSIX parent-directory `fsync` on atomic writes, excluded WebSocket control/text frames from NDT7 download byte counts with clean Close payload draining, and capped TLS worker processes against Linux cgroup memory limits.
- Expanded offline test coverage and CI checks across Python and Node.js, including 6-language i18n key and placeholder parity, static DOM ID validation and Debian maintainer script syntax checks.

## 1.0.1

Fixed clean installation on TOS 7 by removing private directory creation and ownership changes from the package post-install script, and moved that setup into the systemd service start-up once the storage volume and naspeed account are ready.

- Removed `install -d -o naspeed` for `data/`, `logs/` and `run/` from `DEBIAN/postinst`, which failed clean installations before TOS creates the `naspeed` user and failed App Center static checks on maintainer-script ownership changes.
- Moved creation and hardening of `data/` (`0700`), `logs/` (`0700`) and `run/` (`2710`, group `root`) with symlink checks into `naspeed.service`'s start-up preparation, followed by a non-fatal permission check on existing files.
- Hardened `DEBIAN/prerm` so upgrades do not disable the unit prematurely and `dpkg-query` errors cannot abort removal.

## 1.0.0

NASpeed now discloses provider connections, asks before looking up M-Lab servers, restricts access to private files and removes temporary data and logs on uninstall. The TOS configuration checkbox controls whether settings and history are kept.

- Settings lists the endpoints, data and destinations for each provider. Looking up M-Lab servers asks for permission separately from starting a measurement, including in the CLI.
- Uninstalling with configuration retention keeps only existing settings and history among NASpeed's own files. Choosing to delete configuration also clears these files. Updates preserve measurements and preferences.
- The service runs as `naspeed` with a private file-creation mask. The installer sets up restricted directories and the proxy socket uses a restricted group. Systemd limits privileged operations to preparing the proxy path and managing the link.
- The package uses a numeric stable version and sets the TOS beta flag to false.

## 0.4.2

Slow downloads register progress as data arrives, rejected uploads report a failure, and the interface reports when the NAS cannot save a result. History loads details on demand and checks for changes before deleting all results.

- Slow downloads count bytes as they arrive. Each HTTP upload connection starts with a small POST to check that the server accepts uploads. An explicit rejection during the probe or the measurement fails the test. New results distinguish bytes sent or received inside the measurement window from total measurement traffic including warm-up.
- Concurrent requests for the same server list share a lookup. Cached searches expire and the number kept in memory is bounded.
- A disk write failure is reported when changing settings or history. A completed measurement stays on the board if saving it fails.
- History fetches summaries for the chart and medians, and full measurements for the visible rows or a CSV export. It refreshes after a test finishes. Touch controls step through individual results in the chart. Deleting all results checks that the set being deleted still matches the confirmation.
- Closing a window that is following another window's test lets that test continue. Arrow keys browse the server picker and Enter or Space selects the server. Narrow windows show the provider and server together near the Start button during initial setup.

## 0.4.1

A packaging update: the source repository now includes config.ini, naspeed.lang and the control file exactly as the package installs them, and the package lists a GitHub noreply address as its maintainer. The app itself does not change.

- `packaging/` keeps `config.ini`, `naspeed.lang` and `DEBIAN/control` byte for byte as the package installs them, so the configuration that the App Center review checks can be read in the repository. `python tools/build.py --write-metadata` writes them again after a change to the version, this changelog or `packaging/developer.json`; building, `--validate-only` and the tests fail while a copy is out of date.
- The control file of the package names the publisher's GitHub noreply address as the maintainer.

## 0.4.0

Fixes for stopping a test: the Stop button no longer sends an empty request that a proxy could refuse, and closing the NASpeed window stops a running test without saving it. In History, a column of the chart shows its test in the three figures above it, and saved results come in pages.

- The Stop button and Delete all now send an empty JSON body, and the service reads a request body sent in chunks instead of refusing it with 411. A request without a body could be refused on its way through a proxy, so the test went on and was saved.
- Closing the NASpeed window stops a running test, and the stopped test is not saved. The page sends the stop request as it closes, and the service also stops a test started from the web interface when no page has asked for its progress for 20 seconds: the window was closed, the browser crashed or the connection was lost.
- History: picking a column of the chart, with a click or with Enter, shows that test in the three figures above the chart, with a short transition, instead of opening it in the Test view. Picking it again brings back the medians, and the arrow keys move the pick along. Each saved result keeps its Show on the board button.
- History: the list of saved results comes in pages of 10, 25, 50 or 100 results, chosen next to the pager and remembered by the browser. The rows of a new page slide in one after another, without motion when the system asks for reduced motion. The Show more button is gone.
- Settings: the language is picked from a grid of buttons as wide as the panel, like the theme, instead of a small drop-down list.
- A click with the mouse or a touch no longer leaves a focus ring around what it clicked, such as the History chart; moving with the keyboard still shows it.
- Two new tests cover request bodies sent in chunks and the stop of a test that nobody watches.

## 0.3.2

A maintenance release from a full review of NASpeed. A test cut short by a restart of the service now says so instead of staying on screen as running, a few failures report their real cause, and code that nothing used is gone.

- If the NASpeed service restarts during a test, the web interface reports that the test stopped for that reason. Until now the test stayed on screen as if it were still running.
- When deleting a result or the whole history fails, the History view says why, in place of the line that gives how many results it keeps. Until now nothing happened.
- A test that fails while it opens its connections reports the real cause instead of an internal error.
- With Cloudflare, a malformed reply while NASpeed reads the connection details no longer stops the test: it falls back as it already did for network errors. The command line reports an unreachable Cloudflare as unavailable instead of failing.
- The command line prints a dash instead of "None" for a latency it could not measure.
- During a test, the service copies the speed trace only when it gains a point instead of on every update.
- Answers to the browser's preflight requests list only the methods the API uses: GET, POST and OPTIONS.
- Cleanup with no visible change: code that nothing used is gone, the providers share one helper for their short requests to a test server, and the web interface keeps repeated code in shared helpers.
- Five new tests cover these fixes.

## 0.3.1

Automatic mode keeps adding connections while the speed keeps rising, so a service that limits each connection no longer holds the result down. The M-Lab notice now comes before every M-Lab test until you hide it, and Settings describes every provider.

- During the warm-up, automatic mode tries twice as many connections and keeps doubling them, up to the limit set by the NAS's CPU count, while each step still raises the speed by at least half of what the new connections would add at the old speed per connection. The minimum for the speed observed still applies.
- A service that limits each connection, as Cloudflare's upload sometimes does, now gets more connections instead of the count its first second called for. Against a local server that reads each connection at 25 Mbit/s, an upload went from 99 Mbit/s with 4 connections to 787 Mbit/s with 32.
- Lines below 150 Mbit/s now finish with 8 connections instead of 4, and their warm-up, which is discarded, lasts about a second longer.
- Before every M-Lab test, the web interface says what M-Lab publishes as open data and keeps indefinitely: your public IP address, the date and time, and the results. Tick *Don't show this again* to stop it, and turn it back on in *Settings > Providers*. Until now it appeared only until you accepted it once.
- *Settings > Providers* describes each of the four providers, with a link to its website: what it is, how it measures and its main drawback.

## 0.3.0

Results now show the load on the NAS processor and warn when the NAS, rather than your line, may have limited the speed. Upgrades also refresh the interface reliably.

- Each download and upload records the processor load during its measurement window: the whole processor, its busiest core and NASpeed's own share, plus how often the platform held NASpeed back where Linux reports it.
- The result, the history and the command line warn when a saturated processor, a saturated core or a CPU quota may have kept the result below the line's speed. The CSV export gains the load and that reason per direction.
- The interface checks that it is talking to the NASpeed service, and that both are the same version. After an upgrade it reloads once instead of running an outdated copy from the browser cache.
- Upgrades replace the whole interface folder, so files removed from the interface no longer linger on the NAS.
- The App Center listing describes NASpeed in each of its 26 languages, and its release note comes from this file.
- Package builds are reproducible: every date inside the package comes from `SOURCE_DATE_EPOCH` or the last commit, so building the same commit again in the same environment gives the same bytes.
- The tests run on every push to `main` and on every pull request, with Python 3.10 and the latest Python 3.
- The details under each figure wrap between items instead of in the middle of one.

## 0.2.2

First package that installs on TOS 7. It fixes the service socket, refreshes the interface on upgrades and remembers your language and provider.

- The service socket lives in `/usr/local/naspeed/run/` and is linked into `/var/api`, which only root can write, by a privileged step before the service starts. The unit no longer depends on a `naspeed` group, which TOS does not create.
- Upgrades refresh the interface files: TOS only unpacks them on a fresh installation.
- An expired TOS session shows a sign-in notice instead of a broken page.
- The interface language and the provider of the last test are saved on the NAS. The first launch uses English and LibreSpeed.
- Better scrolling inside the TOS window, clearer provider descriptions and clearer history controls.
- 0.2.1 was never released; its fixes are part of this version.

## 0.2.0

First package published as a GitHub Release. It does not install on TOS 7, so use 0.2.2 or newer instead.

- Pushing a raised version to `main` runs the tests, builds the `.deb` and publishes it as a GitHub Release with its SHA-256 checksum.
- Known problem: the service unit requires a `naspeed` group and write access to `/var/api`, and a `chown` in the installation scripts fails, so the TOS App Center cannot install the package.

## 0.1.1

Groundwork for the TOS 7 package and better keyboard navigation. Never released.

- An offline Debian package builder that also runs on Windows, with lifecycle scripts and package tests.
- Keyboard navigation through the whole interface.

## 0.1.0

The first version of the service, the measurement engine, the four providers and the web interface. Never released.

- Latency, download, upload and latency under load, measured the same way for every provider, with one worker process per TLS connection.
- Cloudflare, Ookla, LibreSpeed and M-Lab NDT7 providers.
- A JSON API tied to the TOS session, a web interface with test, history and settings in six languages, and a command line.
