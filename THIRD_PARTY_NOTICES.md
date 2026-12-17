# Third-party notices

This plugin contains code adapted from other MIT-licensed projects. The original
copyright notices are reproduced below.

## dsh-doubao-dock

- Source: https://github.com/Jensen0925/dsh-doubao-dock
- License: MIT
- Used in: `src/doubao-checkin-browser.ts` (the browser-driven daily check-in
  flow: disposable headless browser, CDP native mouse click, a single forwarded
  claim request, and post-claim verification), and the design of
  `src/doubao-accounts.ts` / `src/doubao-activity.ts` (account pool selection
  rules, backup semantics, bounded metadata activity log). These were rewritten
  for this plugin's sealed-credential model; no plaintext session is stored.

```
MIT License

Copyright (c) 2026 Jensen0925

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## magpie-community/plugins

- Source: https://github.com/magpie-community/plugins/tree/main/packages/doubao-work
- License: MIT
- Used in: `src/doubao-quota-notice.ts` (the narrow spent-allowance notice
  matcher and the Beijing recovery-time calculation, adapted from
  `spentNotice` / `maySpend` in `doubao.mjs`) and the request-identity capture
  rules in `src/doubao-auth-browser.ts` (complete query with `runtime_version`,
  device id, and low-entropy Chromium client hints, as in `SESSION` / `own`),
  and `src/doubao-desktop.ts` (the optional real desktop-client bridge: app and
  dedicated-profile startup, page-side task/mode/model/effort controls, and
  reply-block reading adapted from `cdp.mjs` and `doubao.mjs`; check-in, quota
  replay and model discovery are not included).

```
MIT License

Copyright (c) 2026 magpie-community contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
