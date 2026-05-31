# Security Policy

## Supported Versions

The `main` branch is the supported development version.

## Reporting a Vulnerability

Please open a private security advisory on GitHub if available, or contact the maintainer directly.

Include:

- A clear description of the issue.
- Steps to reproduce.
- Affected files or extension permissions.
- Potential impact.

## Data Handling

This extension stores queue state, logs, and settings in `chrome.storage.local`.

Scraped exports are downloaded by Chrome to the user's local downloads folder. The extension does not include a remote server and does not intentionally transmit scraped data to third parties.

## Scope

Security reports should focus on:

- Extension permission misuse.
- Unexpected data exposure.
- Unsafe navigation/click behavior.
- Incorrect persistence or reset behavior.
- Dependency or packaging issues if dependencies are added later.
