# LinkedIn Recent Posts Scraper Extension

Chrome extension for exporting recent or full available post history from LinkedIn personal profiles and company pages.

Use it responsibly and only for data you are allowed to access. LinkedIn may restrict automated collection under its terms or rate-limit suspicious activity.

## What changed

- No more `chunk.txt` workflow. Add LinkedIn URLs directly in the popup.
- The queue, status, counts, and logs persist in `chrome.storage.local`.
- Personal profiles are sent to `/recent-activity/all/`.
- Company, school, and showcase pages are sent to `/posts/?feedView=all`.
- Input is normalized before scraping:
  - `linkedin.com/in/name`
  - `https://www.linkedin.com/in/name/`
  - `/in/name/recent-activity/all/`
  - `company/company-name`
  - URLs with query strings or trailing slashes
  - JSON arrays and pasted comma/newline lists
- Duplicate normalized profiles are ignored.
- Each profile exports a CSV into the `linkedin-scraper/` downloads folder.
- Errors and no-post cases produce a status CSV instead of silently failing.
- Scraping depth is configurable in the popup: latest N posts or until LinkedIn stops loading more posts.
- Retry count and delay between profiles are configurable.
- Individual queue items can be opened, retried, or removed.
- Performance mode can block images, media, and fonts on LinkedIn while scraping to reduce RAM and network use.
- Reset Extension clears stored queue, logs, settings, and active performance rules back to a fresh first-run state.

## Files

```text
.
|-- manifest.json
|-- background.js
|-- popup.html
|-- popup.css
|-- popup.js
|-- contentScript.js
|-- chunk.txt
```

`chunk.txt` is left in the folder for compatibility with the original project, but the extension no longer reads it.

## Installation

1. Open Chrome and go to `chrome://extensions`.
2. Enable Developer mode.
3. Click Load unpacked.
4. Select this extension folder.
5. If you already had the old version loaded, click Reload on the extension card.

## Usage

1. Make sure you are logged into LinkedIn in the same Chrome profile.
2. Click the extension icon.
3. Paste one or more LinkedIn personal or company URLs into the Profiles box.
4. Click Add.
5. Set the run settings:
   - Depth: Latest N posts or Until end.
   - Post limit: used only for Latest N posts.
   - Delay: pause between profiles.
   - Retries: automatic retries before an item is marked failed.
   - Performance mode: blocks heavy LinkedIn media while the scraper is running.
6. Click Save Settings.
7. Click Start.

The extension opens or reuses a LinkedIn tab, visits the normalized activity/posts page, scrolls until the selected depth is reached or the page stops growing, and downloads one CSV per profile.

You can close and reopen the popup while scraping. The queue state, current status, completed items, issues, and logs will still be shown.

## Supported URL Types

Personal profile examples:

```text
https://www.linkedin.com/in/example
linkedin.com/in/example/
/in/example/recent-activity/all/
example
```

Company-like page examples:

```text
https://www.linkedin.com/company/example-company
linkedin.com/school/example-school/
/showcase/example-showcase/posts/
company/example-company
```

A bare value like `example` is treated as a personal profile slug and normalized to `https://www.linkedin.com/in/example/`.

## CSV Columns

```text
ProfileURL, ProfileType, PageName, Content, PostDate, RawTime, Likes, Comments, PostURL, ScrapeMode, Attempt, Status, Message
```

## Reliability Notes

- The default scraper depth is latest 30 posts.
- "Until end" keeps scrolling until LinkedIn stops adding posts. Very large histories can take a long time.
- Posts are collected incrementally while scrolling, so LinkedIn's virtualized feed cannot drop earlier posts from the final CSV.
- Limited runs keep scrolling patiently until the requested post count is reached or a high no-progress safety limit is hit.
- Short feeds finish when the scraper repeatedly sees a stable bottom-of-page state with no LinkedIn loader, or explicit no-more-posts/no-activity text.
- Each profile has an internal runtime budget; if LinkedIn never gives a confident end signal, the scraper returns collected posts and moves to the next queued profile.
- If scroll position, page height, and collected post count stay unchanged for about 10 seconds, the scraper saves what it has and moves on.
- Pause, Clear All, and Reset send a cancel signal to the active LinkedIn tab and ignore stale scrape results from older runs.
- Performance mode is not an official LinkedIn text-only page. It keeps LinkedIn's normal app running, but blocks images, media, and fonts and hides already-rendered media during scraping.
- The background service worker owns the queue, downloads, and persistent state.
- A periodic alarm helps resume queued work if Chrome suspends the service worker.
- If LinkedIn asks for login or verification, the item is marked as an error.
- If LinkedIn changes its DOM classes, update selectors in `contentScript.js`.

## Troubleshooting

- If nothing scrapes, open LinkedIn manually and confirm you are logged in.
- If a personal profile returns no posts, check that the profile has visible activity at `/recent-activity/all/`.
- If downloads do not appear, check Chrome download permissions and the `linkedin-scraper/` folder.
- If the extension state gets messy, use Reset Extension from the popup to clear all stored extension data.
- If the UI shows stale state after code changes, reload the extension from `chrome://extensions`.
