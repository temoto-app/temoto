# Changelog

All notable changes to Temoto (called aios before 0.92.0) that you can see as a user are listed here, newest first.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [0.156.1] - 2027-01-02

### Changed

- Maintenance release. It publishes the changes listed under 0.156.0 as a build; there are no other user-visible changes.

## [0.156.0] - 2027-01-02

### Added

- Files sidebar: a fixed row of icons under the search box for the folders you use most (Downloads, Desktop, Applications, Movies, Documents, Trash, tmp). It stays visible while the tree scrolls; clicking an icon jumps to that folder and opens it.
- The scan status at the bottom of the sidebar now explains in a tooltip what is being scanned and that the index refreshes automatically.

### Changed

- Viewer heading: Copy path now sits at the left end of the address box, Reveal in Finder sits next to Show in Files, and the Preview / Source switch and the icons are packed closer together.
- "New tab in the viewer" moved from the conversation heading to the right end of the viewer heading, and "Open the folder in your editor" moved into the conversation's "…" menu.

### Fixed

- A message scheduled to send later from a brand-new conversation is no longer lost: the conversation used to be cleaned up as abandoned a few minutes later, so the message was never sent. Conversations with a scheduled message are now kept and get a title from the message. Scheduled messages that already lost their conversation come back as a draft in a new conversation, with a note that they were not sent.
- The file-name and file-content search boxes no longer keep the previous query when you clear the box and switch the sidebar right away.

## [0.155.1] - 2027-01-02

### Changed

- Maintenance release. It publishes the changes listed under 0.155.0 as a build; there are no other user-visible changes.

## [0.155.0] - 2027-01-01

### Fixed

- Conversations saved earlier with a backend other than the default one are trimmed once on the first start: large tool arguments (such as the full text of a file being written) that were stored whole are cut down to the usual limit.
- Gmail triggers no longer slow down on a message whose authentication header repeats the same property many times.
- Secrets written as groups of letters or digits (`secret = "abcd efgh ijkl mnop"`, `secret = "1234 5678 9012 3456"`) or containing a `$` inside single quotes are now masked before a conversation is saved.
- A very long search term no longer makes search hang: terms are limited to 1,000 characters and 128 words, the rest is ignored, and filters such as `ext:md` at the end are kept.

### Added

- The Contents search now says "Only some of the results are shown" when there were more matches than it lists.

## [0.154.1] - 2027-01-01

### Changed

- Maintenance release. It publishes the changes listed under 0.154.0 as a build; there are no other user-visible changes.

## [0.154.0] - 2027-01-01

### Fixed

- A download link typed into the web view's address bar is now handed to your default browser even when the page you were on keeps loading things in the background.
- When a page asks "Leave site?" after it tried to move to another page by itself, choosing Leave now goes to that page instead of reloading the current one.
- Secrets written as plain quoted strings (`token = "…"`, `secret = "…"`) or assigned through a subscript (`os.environ["TOKEN"] = …`, `headers["Authorization"] = …`) are now masked before a conversation is saved.
- Gmail import no longer stalls on a message with an extremely long From or To header.
- With a backend other than the default one, large tool arguments (such as the full text of a file being written) are now trimmed before the conversation is saved.

## [0.153.2] - 2026-12-31

### Changed

- The three search boxes are now labelled Contents, File names and Conversations, with line icons in place of emoji.
- Each search box has a local / global switch: local (the default) narrows results to the current working folder, and the choice is remembered per box and per conversation.
- The empty viewer now always shows an input box in its header, replacing the large box in the middle.

## [0.153.1] - 2026-12-31

### Changed

- Maintenance release. It publishes the changes listed under 0.153.0 as a build; there are no other user-visible changes.

## [0.153.0] - 2026-12-30

### Fixed

- Search: words made of letters and digits, such as `EC2`, `sha256` or `python3`, now find documents and conversations written in Japanese. Before, they found only text without Japanese.
- Search: one large file that repeats the word many times no longer pushes the other files out of the results.
- Search: long files are now searchable up to their first 256 KB whatever the length of their lines. Before, files with long lines were cut at about half of that. Files already indexed are brought up to date in the background.
- The AI's search tools: the passage the AI opens from a search result is now the one that matched. Before, it could be a passage of another document.
- Gmail: a mail whose plain-text part is empty, or that carries its text only as HTML next to other parts, now has its HTML body in search and in what the AI reads. Before, the body was missing.
- Gmail: one mail with a very large amount of broken HTML no longer stops the import of the mails after it.
- Gmail: a mail that failed to download during the first full import is now fetched again later (up to three tries). Before, it was skipped for good.
- Scheduled runs: when several runs fall on the same minute and the limit of conversations running at once is reached, the ones that do not fit now start at the next check instead of failing. A run set for one time only is no longer lost this way.
- Spreadsheets (`.xlsx`): what you type or edit right after a save, while the file is being read again, is kept.
- "Continue from a CLI conversation": a conversation that begins with a large first message, such as a pasted image, now appears in the list.
- Deleting a conversation no longer removes a git worktree that another conversation uses as its working folder.
- A conversation whose worktree is on a disk that is not connected right now keeps its link to that worktree. Sending is refused with the reason until the folder can be read again. Before, the link was dropped and later edits went into the main working copy.
- "Rewind to here" on the first message of a conversation that was itself made by a rewind, continued from a CLI conversation, or handed off now keeps the earlier context. Before, it started a conversation with no context.
- Web pages: when you choose to stay on a page, or a link turns out to be a download or returns nothing, the address bar and the tab go back to the page you are on, and the link can be opened again.
- Web pages: a tab that failed to load and then loaded after a reload is no longer loaded again each time you come back to it, so what you were typing stays.
- Web pages: coming back to a tab whose page crashed now loads the page again instead of showing an empty view.

## [0.152.1] - 2026-12-30

### Changed

- Maintenance release. It publishes the changes listed under 0.152.0 as a build; there are no other user-visible changes.

## [0.152.0] - 2026-12-30

### Fixed

- Keys, secrets and tokens written as a string of a program are now masked to their end before a conversation is saved: `SECRET_KEY = b'…'`, `api_key = f"…"`, `token = b"…"`, `Authorization: f"Bearer …"`, and single-quoted values that contain `\'`. Before, such values were not masked at all. Short values (under 8 characters, 12 for `token`) and strings that only refer to other values, such as `f"{data["access_token"]}"`, are left as they are.

## [0.151.3] - 2026-12-30

### Changed

- Maintenance release. It publishes the changes listed under 0.151.2 as a build; there are no other user-visible changes.

## [0.151.2] - 2026-12-30

### Fixed

- Passwords written as a string of a program are now masked to their end before a conversation is saved: `password = b"…"`, `f"…"`, `r"…"`, `$'…'`, and single-quoted values that contain `\'` such as `password='it\'s a secret'`. Before, only the prefix or the first word was masked and the rest stayed readable.

## [0.151.1] - 2026-12-30

### Changed

- Maintenance release. It publishes the changes listed under 0.151.0 as a build; there are no other user-visible changes.

## [0.151.0] - 2026-12-30

### Fixed

- When a conversation could not start (for example because its working folder was gone), it kept showing "Generating a response…" and the stop button until you sent again. It now returns to idle right after the error.
- Opening Settings (or another screen outside the viewer) while a web page is in full screen now leaves full screen. Before, the screen opened behind the page and could not be seen.
- The "not found" bubble for a link to a missing file now stays beside the link when a notice bar appears above the conversation and moves the text down.
- The "Open in browser" bar of the HTML viewer comes back after you close it, open another HTML file and return.
- About and the copied version text no longer contain a "Commit: unknown" line in builds that carry no commit.

## [0.150.0] - 2026-12-30

### Changed

- No user-visible changes. This version adds automated checks for behavior that was previously verified by hand.

## [0.149.1] - 2026-12-29

### Changed

- Maintenance release. It publishes the changes listed under 0.149.0 as a build; there are no other user-visible changes.

## [0.149.0] - 2026-12-29

### Changed

- Exports and automatic backups are now saved as `.temotodata` files (the default name of an export starts with `temoto-data-`). Existing `.aiosdata` files can still be imported and restored, and old backup generations are rotated out as before. Older versions of Temoto cannot select or restore `.temotodata` files.

## [0.148.1] - 2026-12-29

### Changed

- Maintenance release. It publishes the changes listed under 0.148.0 as a build; there are no other user-visible changes.

## [0.148.0] - 2026-12-29

### Fixed

- The "Backup failed" badge in the bottom bar was white text on a light background in the light theme and could not be read. Right after restoring from a backup, the badge now says that the backup passphrase is not set instead of saying that a backup failed.

- When a backend is not installed, the Model menu showed an internal code as the reason. It now shows the same sentence as the settings.

- Sending in a conversation whose working folder no longer exists (deleted, moved, or on a disk that is not connected) showed only "spawn … ENOENT", which read as if the agent CLI were missing. It now says that the working folder was not found, with its path.

- "Open log" on an error notice did nothing when there was no log file. It now says that the log could not be opened and where the folder is.

- When address bar suggestions or a context menu appeared under a mouse pointer that was not moving, the item under the pointer became the selection, so pressing Enter could choose it. An item is now selected only when you actually move the pointer onto it.

- Password-protected ZIP files could not be opened: neither the Open button nor Enter did anything in the password field. Both work now, and a wrong password says so.

- Jumping to a page of a PDF (a page number in a link, or the page box) scrolled a little too far, so the top of the page was hidden behind the toolbar.

- Links to files and to conversations inside Word documents did nothing when clicked. They now open like the same links in Markdown.

- Opening a PDF from a search that used a filter such as `ext:pdf` put the filter into the viewer's find box, which then found nothing. Only the search words are carried over now, from the sidebar search and from the start screen.

- Opening a CSV file from a search hit that lies below the rows shown in the table did not show the match. The file now opens as text at that line; a hit inside the table still opens the table.

- Passwords written as `PGPASSWORD=…`, `curl -u user:…`, `--password …` (separated by a space) and `mysqladmin -p…` are now masked before a conversation is saved, including quoted and escaped forms.

## [0.147.0] - 2026-12-29

### Changed

- No user-visible changes. This version adds automated checks for behavior that was previously verified by hand.

## [0.146.1] - 2026-12-29

### Changed

- Maintenance release. It publishes the changes listed under 0.146.0 as a build; there are no other user-visible changes.

## [0.146.0] - 2026-12-29

### Changed

- A conversation created from the New Thread dialog now starts with the cursor in the prompt box, whichever way you create it (a folder in the list, "No project", Open Folder, dropping a folder, or continuing a transcript).

- Updates of Temoto and of the agent CLI are no longer downloaded automatically while the Mac is on a personal hotspot, a mobile connection, or a network in Low Data Mode. The update settings say why, and the Install / Update now buttons still download right away. Automatic downloads resume on the next check after you are back on a regular network.

### Fixed

- When a permission prompt or a question appeared under a mouse pointer that was not moving, the row under the pointer became the selection, so pressing Enter could choose "Always allow" instead of "Allow". A row is now selected only when you actually move the pointer onto it.

## [0.145.1] - 2026-12-29

### Changed

- Maintenance release. It publishes the changes listed under 0.145.0 as a build; there are no other user-visible changes.

## [0.145.0] - 2026-12-29

### Changed

- The input on the start screen of the viewer now has a shorter placeholder ("URL or search") and no longer shows the shortcut keys at its right end. The shortcuts themselves and opening a file by typing its name work as before.

## [0.144.1] - 2026-12-28

### Changed

- Maintenance release. It publishes the changes listed under 0.144.0 as a build; there are no other user-visible changes.

## [0.144.0] - 2026-12-27

### Fixed

- Secrets in tool calls are now masked in more places before a conversation is saved: when a long command, heading or title is shortened in the middle of a secret, and when the password of a `mysql` command is on a continued line. Conversations saved by earlier versions are not changed.

## [0.143.0] - 2026-12-27

### Added

- Settings → Agent CLI now shows whether Python and ffmpeg are available on your Mac, with a command to copy if one is missing. The assistant uses them when it makes Word, Excel or video files.

### Fixed

- A secret inside a long command or in a tool's arguments (a password in a database URL, a private key, a token) could be left readable in the saved record of an approval request. The record is now masked before it is shortened. The approval prompt itself still shows the full text so you can see what you are approving. Records saved by earlier versions are not changed.

## [0.142.0] - 2026-12-27

### Added

- The assistant can now make a PDF without Python or anything else installed: it writes an HTML file and Temoto turns it into a PDF with its built-in browser engine. The page is drawn with scripts off and no access to the network; it can use images, style sheets and fonts in the same folder as the HTML file. Page size and margins come from the CSS `@page` rule.

### Changed

- The "New tab" buttons (in the conversation header and in the Web list of the sidebar) now open the start page, the same as ⌘T.

### Fixed

- Updates now switch over by themselves while you are away. Until this version an update that had been downloaded only took effect when you quit or pressed "Restart to update". Temoto waits while a conversation is working, while something is playing or a call is open in a web tab, during an export or a backup, and when the update would ask for your keychain password; Settings → Updates says what it is waiting for. The window comes back without taking the keyboard focus. This starts with the update after this one.
- On the start page, when the file name search fails, Enter no longer sends what you typed to a web search. Pick the web search row yourself if that is what you want.

## [0.141.0] - 2026-12-27

### Changed

- The start page of the viewer now has one input that is always there. Type a URL, words to search for, or part of a file name: it offers matching files (by name and by content) and a web search, and Enter opens the first one. ⌘P and ⌘T put the cursor in it. Recent items show the site's icon or an icon for the kind of file.
- The start page is now the first step of the viewer's Back / Forward history in every conversation: keep pressing Back and you arrive there, and Forward takes you back. ⌘T opens the start page as a step of its own, and ⌘W on it returns to what you were looking at.

### Fixed

- The approval prompt for a tool that sends something out (an email, for example) now shows every body it carries (a plain one and an HTML one), recipients in a shape it does not recognise, and any other argument, instead of leaving them out. When a long body is cut, the prompt says how much was cut.

## [0.140.1] - 2026-12-27

### Changed

- Maintenance release. It publishes the changes listed under 0.140.0 as a build; there are no other user-visible changes.

## [0.140.0] - 2026-12-26

### Changed

- The address bar in the viewer stays readable in a narrow pane, including in Web tabs: buttons that do not fit now move into a "…" (More Actions) menu.

### Fixed

- "Reveal in Finder" now brings Finder to the front. Its window used to open behind Temoto, so it looked as if nothing happened.
- Approval prompts now show the whole request, with nothing replaced by `[redacted]`: the mask could hide part of what was about to run. Passwords and keys in a command are therefore visible in the prompt while it waits for your answer. What is stored, listed in Settings and logged is masked as before.
- Blank-looking lines can no longer push the rest of a message out of sight when you approve a proposed write or something to be sent.
- "Always allow" and the per-conversation, per-job and per-Teammate permissions now match only the same command: indentation, quoted spaces, non-breaking spaces and backslashes count. Some commands you allowed earlier will be asked about once more.
- Newly allowed commands with several lines are listed with their lines in Settings and in a job's permissions.
- Signing out of an extension's account, or signing in to a different one, now also drops the events that were still waiting to start a conversation. Signing in again to the same account keeps them. The trigger list shows how many were dropped.
- Source Control no longer follows a repository's pointers (a `.git` file, links inside `.git`, paths in its config) into an external volume you have not allowed, a cloud storage folder or a protected folder; such a repository is refused before git starts.
- "Reveal in Finder" and "Open in external editor" now refuse credentials, other users' folders and volumes you have not allowed also when the path is written as `/System/Volumes/Data/…`.

## [0.139.0] - 2026-12-26

### Added

- "Send later" can now be set to 5 minutes after the 5-hour usage window resets.
- "Clear Viewer History" is now also available by right-clicking "Recently opened" on the start screen.

### Fixed

- Allow and Deny are now in view as soon as an approval appears, even in a small window; long prompts, plans and commands scroll inside the card, with a "More below" label.
- Commands with several lines are now shown on separate lines, and in full, when you are asked to approve them.
- "Always allow" for a one-line command no longer also allows the same words split over several lines; commands of several lines that you allowed before are asked about once more.
- If Temoto started while you were logged out and you then logged in outside the app, sending again now works right away instead of repeating "Not logged in".
- The Source Control view now shows its folder's path in the heading, and it is still there when you come back to the conversation or restart the app. Buttons that do nothing in that view are no longer shown.
- Opening Files with its icon right after clicking in the viewer now selects the file you are viewing, with the working folder one step back.
- A file name in a reply that is not in the folder the reply mentions is now looked up in the conversation's folder and then by name, instead of only saying it was not found.
- The file address bar's suggestions are readable even when the viewer's heading is crowded.
- Buttons in the About section and on an extension's page no longer wrap their labels in narrow panes.
- The "link not found" bubble now closes when the viewer is maximized.

## [0.138.0] - 2026-12-25

### Changed

- Maintenance release. Internal checks only; there are no user-visible changes.

## [0.137.1] - 2026-12-25

### Changed

- Maintenance release. It publishes the changes listed under 0.137.0 as a build; there are no other user-visible changes.

## [0.137.0] - 2026-12-25

### Changed

- `.xlsx` files look much closer to Excel: fonts, colors, fills, borders, alignment, number and date formats, table styles, merged cells, hidden rows and columns, frozen panes and simple conditional formats are shown, and long text runs over the empty cells beside it. The sheet stays white in the dark theme so the file's own colors are right. Column widths now follow the workbook's default font (sheets using Yu Gothic or MS PGothic were drawn too narrow). Color scales, data bars, charts and text with mixed formatting are not drawn.
- In `.xlsx` files, rows hidden by a filter are left out when you delete or copy a range, and scrolling to the right edge shows more columns.
- When a reply names exactly one folder by its full path, file names written as plain text are now links too, not only those in code style. Relative folders in the same reply (`ref/`) no longer turn this off.

### Fixed

- "Reveal in Finder" no longer does nothing without a word: when a file cannot be shown (it was moved or deleted, its volume is not connected, or it is in an excluded location), the reason appears.

## [0.136.1] - 2026-12-24

### Changed

- Maintenance release. It publishes the changes listed under 0.136.0 as a build; there are no other user-visible changes.

## [0.136.0] - 2026-12-24

### Added

- With nothing open, the viewer now shows a start screen: how to open a file or a URL, the changed files in the conversation's git repository (click one to see its diff), and the files and web pages opened recently in the same folder. You can also drop a file onto the empty viewer to open it.
- Ask in a conversation for something to be done regularly and the AI can register a scheduled run. You see the whole prompt, the times, the folder and the model and decide every time; such runs are at least an hour apart, and there can be up to 10 of them. They are marked "added by AI" in the list.

### Changed

- **Scheduled runs no longer use the OS sandbox by default, and existing jobs are switched off too.** Turn it on per job with the "OS sandbox" checkbox in the job's editor; the list marks the jobs that use it.
- The official repository card in Settings now opens the releases page.
- Switching to English input in search fields is now off by default and applies only to the search fields in the sidebar. You can turn it on in Settings > Input (macOS only). In some setups the input source switches back right away; this is a known problem.
- A trigger whose working folder cannot be used (for example, because its external volume is disconnected) now waits and shows why, instead of starting a conversation without the folder. It starts once the folder is back.
- A folder on an allowed volume that is currently disconnected can now be saved as the working folder of a trigger, a scheduled run or a Teammate.
- "Clear Viewer History" also removes that conversation's entries from the recent list on the start screen.
- When a reply names exactly one folder, file names written next to it in code style (`a.png`, `b/x.png`) are now links that open from that folder.

### Fixed

- A path in a reply is now a link even when the Japanese text after it contains a `/` further on.
- With a backend other than the default one, resuming a conversation no longer continues with the previous model when switching to the chosen one fails; it retries once, then stops and shows the reason.
- Signing out of an Extension's account no longer lets a sync that was still running show a notification or start a conversation.
- A scheduled run no longer starts on a different disk that happens to have the same name as an allowed volume.
- When a search times out or fails, the search field now says so and offers Retry, instead of looking like there were no results.
- A request arriving while the app quits no longer tries to write to the closed database.
- Files could stay missing from search, or deleted files could stay listed, for up to a week after a scan was interrupted, cut short in a very large folder, or failed. The next scan now catches up.

## [0.135.1] - 2026-12-23

### Changed

- Maintenance release. It publishes the changes listed under 0.135.0 as a build; there are no other user-visible changes.

## [0.135.0] - 2026-12-23

### Fixed

- With a backend other than the default one, resuming a conversation whose earlier messages cannot be loaded now stops with the reason instead of silently starting a new conversation without its context. Sending again retries.
- When that backend's server cannot start, the model list in settings and dialogs no longer waits up to 15 seconds on every refresh.
- A path in a reply that is followed by Japanese text without a space (as in "結果は/tmp/x/にあります") now opens the folder or file that exists, instead of "not found".
- A link inside your home folder that points to a volume you have not allowed, another user's home, a network mount or a protected folder is now refused before it is touched, so a stalled network drive no longer freezes the app and no permission prompt appears. A link under a volume that is currently unplugged now says its target is outside the allowed range instead of "not found".
- After signing out of the calendar, events of the old account no longer come back in the sidebar.
- If the stored sign-in file could not be read for a moment at launch, Gmail and Calendar no longer keep asking you to set up the client again.
- Search no longer loses a drive's files when you remove its permission and allow it again while a rescan is running, and files deleted while a scan was interrupted are cleaned up by the next scan. A database error at the start of a scan no longer crashes the indexer; the scan is retried later.

## [0.134.0] - 2026-12-22

### Changed

- Invitations you declined are now marked in the calendar: struck through in the sidebar, and labelled as declined when the AI lists events.

### Fixed

- With a backend other than the default one, a conversation that fails to start now shows the actual reason instead of "exited without sending a completion event". The model list also recovers without restarting the app after the backend's server fails to start or stops, and a failed refresh no longer empties it.
- Ejecting an allowed external drive, swapping it for another disk with the same name, or temporarily losing access to a folder no longer removes its files from the index or indexes the wrong disk.
- Scanning and search stay responsive when a network volume stops answering.
- If the search index process keeps crashing right after it starts, Temoto now stops restarting it and shows the reason instead of retrying forever.
- Files whose indexed text has not changed, such as large logs that keep growing, are no longer re-indexed every time they are touched.
- Search excerpts from files with very long lines no longer start with a broken character when the cut falls on an emoji.
- Opening a folder or file that links to a disconnected network drive or a macOS-protected location through Source Control or an extension is now refused right away instead of freezing the app or raising a privacy prompt.
- A damaged or temporarily unreadable credentials file no longer causes other extensions' saved sign-ins to be erased, and an interrupted first launch no longer leaves the app unable to save conversations.
- "Trust This Host's Certificate" now trusts only the certificate the message was about, and asks again if the site has since presented a different one.
- If saving a file fails partway, the previous contents are restored, and you are warned if they could not be.
- Signing out while mail is syncing no longer leaves the previous account's address and sync position behind.
- After an extension updates, calls made during the update now run the new version instead of leaving the old one running.
- Calendar event lookups now list events in time order and say when there are more than were returned.
- Clicking a folder path in a reply now opens it in Files even when the folder was just created or is written as `/private/tmp/…`, and a folder that Files cannot show now says so and offers "Show in Finder".
- Changes that are far apart in a medium-sized file now show as separate changes in the diff view instead of one large block.

## [0.133.1] - 2026-12-21

### Changed

- Maintenance release. It publishes the changes listed under 0.133.0 as a build; there are no other user-visible changes.

## [0.133.0] - 2026-12-21

### Changed

- Maintenance release. This version adds checks only; there are no user-visible changes.

## [0.132.0] - 2026-12-20

### Changed

- The consent text for an extension's Web view sign-in now says that, within the hosts the extension declares, the AI may decide which pages are read.

### Fixed

- Backups no longer leave out a stopped sub-agent's finish record, so the "Backup incomplete" notice it caused goes away. Rows that are broken in the database itself are now written to the log instead of raising the notice.
- Closing a Web tab that was not in front no longer leaves an empty step in Back / Forward, and closing one of two tabs showing the same page keeps that page in the history.

## [0.131.1] - 2026-12-20

### Changed

- Maintenance release. It publishes the changes listed under 0.131.0 as a build; there are no other user-visible changes.

## [0.131.0] - 2026-12-20

### Changed

- The model and thinking level are chosen with side-by-side buttons again, as before 0.124. In a narrow prompt area the names get shorter instead of wrapping.

### Fixed

- In a narrow conversation pane, the question-jump buttons shrink to just up / down and the pinned question is hidden, so they no longer cover the text.
- Turning an extension on or off now updates the Triggers section of the scheduled tasks view right away, without a restart.
- In Japanese, the actions a trigger rule can let the AI propose (such as creating a Gmail reply draft) are shown in Japanese.
- The AI browser's first-time site card now says the answer is remembered (it said it always asks), and is written in the display language.
- In the AI browser, a consent for an IP address or a local name now covers only the scheme it was given for (http or https). Consents saved by earlier versions for such addresses are asked again once.
- In the first window after launch, video previews in Files play and local images in answers appear (before, they needed a reload).
- Files whose preview cannot be made (such as some AVI, MKV or WebM videos and damaged images) no longer show a generic app icon as their preview.
- Hiding and showing the viewer no longer jumps back to an older reading position after you went Back and kept reading.
- An HTML or Markdown file you were reading in Source opens in Source at the same line again when you go Back past a different kind of file.

## [0.130.0] - 2026-12-19

### Changed

- No visible changes in this version. More automatic checks were added for file previews in Files, file name order, per-conversation Web tabs, the viewer's reading position, scheduled tasks with several times a day, and the model menu's keyboard use.

## [0.129.0] - 2026-12-19

### Changed

- No visible changes in this version. More automatic checks were added for the sign-in notice, the viewer history, and how the viewer keeps your reading position.

## [0.128.0] - 2026-12-19

### Changed

- The notice shown when your sign-in has expired now looks like a regular sign-in prompt instead of an error: a padlock icon, larger text, and a larger "Log in" button. Once you are signed in again, the notice turns quiet and "Send again" becomes the main button.

## [0.127.1] - 2026-12-19

### Changed

- Maintenance release. It publishes the changes listed under 0.127.0 as a build; there are no other user-visible changes.

## [0.127.0] - 2026-12-19

### Added

- Right-click the back / forward arrows in the viewer header and choose "Clear Viewer History" to empty the back / forward list of the current conversation. The file you have open stays open, and other conversations are not affected.

### Changed

- When you rewind and branch a conversation, the new conversation starts with the viewer's back / forward list and remembered positions of the original one. Clear them with "Clear Viewer History" if you do not need them.

## [0.126.0] - 2026-12-18

### Added

- Settings > Update has a card that opens the official repository on GitHub in the built-in Web view.

### Changed

- Going back and forward in the viewer now returns to where you were in more kinds of files: images (zoom and scroll), videos (playback time; they do not start playing by themselves), Word and Excel files (the sheet and scroll), zip archives, `.diff` / `.patch` files, and Web pages (only when the address is the same).

## [0.125.1] - 2026-12-18

### Changed

- Maintenance release. It publishes the changes listed under 0.125.0 as a build; there are no other user-visible changes.

## [0.125.0] - 2026-12-17

### Fixed

- Extensions (such as the built-in viewers) can no longer read a file through a symbolic link that leads into a place you have not allowed, such as an external volume you have not allowed or a cloud storage folder. Files on volumes you have allowed open as before.

### Changed

- Sorting by name in the Files tree now works like the VS Code Explorer: upper and lower case are not told apart, numbers are compared as numbers (file2 comes before file10), and accented letters and kana sort where you expect them.

## [0.124.0] - 2026-12-17

### Fixed

- Sites you open in the Web view (Redmine, Slack and others) no longer sign you out every time Temoto restarts: login cookies that end with the browsing session are now kept across a restart (encrypted, and removed with "Logged-in sites"), and cookies are written to disk right away so a crash or an update restart does not lose them.
- Hover details and previews in Files, thumbnails in the recent list, and pictures and videos shown in a conversation work again for files on an external volume you have allowed (0.123.0 refused every volume), while a symbolic link that leads into a place you have not allowed is now refused there too.

### Changed

- The row under the prompt box is tidier: the model and the thinking depth are now small menu buttons that show the current choice, on one row with the attach icons and auto-pick, all the same height and shape. Each thinking level in the menu still shows its description.

## [0.123.1] - 2026-12-17

### Changed

- Maintenance release. It publishes the changes listed under 0.123.0 as a build; there are no other user-visible changes.

## [0.123.0] - 2026-12-16

### Added

- Hovering an image or video in the Files tree now shows a small preview (up to 240 px, never enlarged) above its details. Videos play silently in a loop while the hover bubble is open.

### Fixed

- Temoto no longer freezes for several seconds right after launch on profiles with many conversations. Each conversation's task list and context usage are now restored in the background after the window appears.
- Quitting no longer hangs when a print dialog opened by a local HTML page is still showing. Temoto now exits a few seconds after it has finished shutting down.

## [0.122.3] - 2026-12-16

### Changed

- Maintenance release. It publishes the changes listed under 0.122.2 as a build; there are no other user-visible changes.

## [0.122.2] - 2026-12-15

### Changed

- Pages opened from a local HTML file can no longer open the print dialog either, including from frames inside the page, so a page can no longer keep Temoto from quitting this way in most cases.

## [0.122.1] - 2026-12-15

### Changed

- Pages the AI opens in its own tab now go through the built-in proxy even when macOS uses a proxy server or a proxy auto-configuration (PAC), and their WebRTC connections go through it too. Proxies running on this Mac, such as ClashX, keep working. With a PAC, addresses on this Mac or your local network may not open in the AI's tab even after you allow them.
- This Mac's own public addresses are now treated like internal addresses: pages the AI opens cannot reach them.
- When a backup leaves out some events, the backup label and settings now show why (for example, an event that was too long), and the log records which ones.

### Fixed

- A folder moved or renamed outside Temoto showed only some of its files in Files. Opening the folder now lists everything on disk and repairs the index.

## [0.121.0] - 2026-12-15

### Changed

- Pages the AI opens in its own tab now go through a built-in proxy that connects only to addresses it has checked, so a site can no longer reach this Mac or your local network by changing what its name points to. Your consent to an internal address now applies only to that page itself and to the AI moving there, not to requests from other sites.
- In the built-in web view, a page's alert, confirm and "leave this page?" prompts now appear as a thin bar above the page instead of silently freezing it. Pages can no longer open the print dialog.
- Going back and forward in the viewer restores the scroll position of HTML source, and switching conversations restores each file's own position instead of the position of a file from another conversation.

### Fixed

- "Previous change" in the diff viewer no longer skips the last visible change when the view is a few pixels above the end.
- File suggestions in the address bar now appear when the conversation folder is reached through a symbolic link.
- Trigger and scheduled task names from the Gmail, Calendar and Bitbucket extensions are now shown in the display language, and the Gmail extension's description is up to date.

## [0.120.0] - 2026-12-13

### Changed

- The usage panel now shows how far each limit window has elapsed (a marker on the bar and a "Now: …" line) and whether you are on pace to stay within the limit before it resets.
- Pages the AI opens in its own tab no longer appear in your browsing history or address suggestions, and their site icons are no longer fetched.

## [0.119.2] - 2026-12-12

### Changed

- Requests to internal or local network addresses now always ask for confirmation, even in conversations where everything is delegated.
- When no window is open, a page the AI asks to open is no longer loaded automatically; a "Load" label appears when you return.
- Restored web pages whose address cannot be verified are no longer loaded automatically.

## [0.119.1] - 2026-12-11

### Changed

- Maintenance release. It publishes the changes listed under 0.119.0 as a build; there are no other user-visible changes.

## [0.119.0] - 2026-12-11

### Added

- The AI can now click, type, choose from lists and press keys on its own tabs in the built-in web view. It asks once per site before it operates a site (separately from reading it, and also in conversations where you delegated everything), and it asks before a page sends what it typed or clicked (the page's own form posts and same-site requests). An approval covers only the requests shown in the card. The AI does not type into password fields.
- The AI's browser asks before it reaches an address on this Mac or your local network (for example `localhost` or a router page), also in conversations where you delegated everything. Requests from its pages to such addresses are refused unless you allowed that address.
- A page the AI asked to open while you were not looking at the conversation is not loaded on its own: the tab shows the address and a Load button, and the AI cannot read it until you press it.
- "Stop" next to the AI mark on a web tab takes the tab away from the AI. The page is not loaded with your sign-in until you press Load yourself, and the AI cannot read the tab until then.
- Settings > Web view > "Sites the AI Can Operate" shows whether a site is allowed for reading only or for operating, and lets you withdraw only the operating permission. "Signed-in Sites" has a section for the AI's browser.
- Scheduled tasks and triggers show "No sandbox" on their row when a run that should have been sandboxed ran without the OS sandbox.

### Changed

- When the AI asks to create a Gmail reply draft in a conversation you are in, the approval shows the recipient and subject read from the original mail.
- With a CLI version newer than the ones Temoto knows, scheduled tasks, triggers and drills now start with the OS sandbox instead of without it.
- The installed app ignores the `--remote-debugging-port` family of switches and the `ELECTRON_RENDERER_URL` variable.

### Fixed

- The first message of a conversation could be sent before connectors such as Gmail had loaded, so the AI answered that they were not connected. Temoto now waits for them (up to 2.5 seconds when there are none).
- Stopping or interrupting a conversation now also cancels tool calls that were waiting to ask for approval.

## [0.118.1] - 2026-12-10

### Changed

- Maintenance release. It publishes the changes listed under 0.118.0 as a build; there are no other user-visible changes.

## [0.118.0] - 2026-12-10

### Added

- The AI can read pages in the built-in web view on its own tabs: open a page in a new tab, read it, take a screenshot, scroll, and move to another page. It asks once per site before it touches a site, and you can withdraw a site under Settings > Web view > "Sites the AI Can Operate". The AI's tabs are marked "AI", use their own sign-ins (separate from yours), and cannot touch tabs you opened. It cannot click or type yet. Scheduled tasks and triggers cannot use this.
- Triggers can let the AI propose a write instead of doing it: a rule lists the operations the AI may propose (none by default), the unattended conversation shows the proposal with its recipient, subject and body, and nothing leaves until you press Run. The first operation is a Gmail reply draft (a draft only, never sent). Proposals expire after 7 days.
- Help has a section on triggers.

### Changed

- The path field above the viewer is a little wider, and a path that does not fit now drops its beginning and keeps the file name visible. Click the field to see and edit the whole path.
- A trigger rule whose queue is full shows "Carried over: the queue is full" on its row in the Scheduled view while it is waiting.

### Fixed

- With the current CLI versions (2.1.339 and 2.1.340), scheduled tasks, triggers and drills started without the OS sandbox because Temoto did not know those versions. They run sandboxed again.
- The popover for a Markdown link whose file does not exist did not appear.
- Typing a file name that does not exist (for example `notes.md`) into the path field no longer opens a website of that name.
- A trigger no longer starts a second conversation for the same event when its record could not be written.

## [0.117.2] - 2026-12-09

### Changed

- Maintenance release. There are no user-visible changes since 0.117.1.

## [0.117.1] - 2026-12-09

### Changed

- Maintenance release. It publishes the changes listed under 0.117.0 as a build; there are no other user-visible changes.

## [0.117.0] - 2026-12-08

### Added

- Triggers can batch events: a rule with "Batch for (minutes)" set collects the events that arrive within that time and starts one conversation for all of them instead of one conversation per event. 0 keeps the previous behavior.
- Hovering a row in the Files tree for half a second shows details of the file: size, dates, kind and, for audio, video and images, what is inside (duration, sample rate, channels, resolution, frame rate, rotation). Temoto reads the file headers itself and runs no external command. Files on network or external volumes, and iCloud files that are not downloaded, show the name only.

### Changed

- The tabs of the built-in web view now belong to each conversation instead of each window. Switching conversations shows that conversation's tabs, and they come back after a restart.
- On a Mac with several user accounts, Temoto no longer replaces an app that another account installed, even when the folder is writable. It explains how to install your own copy instead.

### Fixed

- With a version of the agent CLI that Temoto does not know yet, one failed start-up check could leave every later conversation without Temoto's own tools (approvals, search, opening files) until the CLI was updated. The check is now repeated.

## [0.116.1] - 2026-12-08

### Changed

- Maintenance release. It publishes the changes listed under 0.116.0 as a build; there are no other user-visible changes.

## [0.116.0] - 2026-12-08

### Added

- Scheduled runs can have several times a day (for example 09:00, 12:00, 15:00 and 18:00), on every day or on chosen weekdays. Times must be at least 5 minutes apart.
- Files and folders in the Files tree can be moved to the Trash: a trash button on the row, the right-click menu, or Delete / Cmd+Backspace. Nothing is deleted for good; your home folder, the standard folders in it, the app itself and the working folder of a running conversation are refused.
- The right-click menu on selected text has "Search Google for …", which opens the results in a tab of the built-in web view.
- The menu bar menu shows your usage (session and weekly, with the time until each resets), a heading for each group of items, and what the number next to the icon means.
- Spreadsheets: select a range of cells, copy it, paste from Excel or Numbers (formulas included, checked the same way as typing them), and drag the edge of a column or row heading to resize it. Sizes are saved back to .xlsx files.
- In the bar that appears when you close a draft of a file that no longer exists, "Copy to clipboard" lets you take the text with you.

### Changed

- If Temoto sits in a place your account cannot update (for example an app another user put in /Applications), it now says so in Settings before downloading anything, with how to reinstall it into the Applications folder in your home. A copy installed from the DMG into that folder now updates automatically.
- Spreadsheets now use the column widths stored in the file instead of fitting every column automatically.
- Whether each role in the sidebar is collapsed is remembered per window.
- The app is built so that other programs can no longer start it as a plain script runner under Temoto's identity. The helper that connects a conversation to Temoto's own tools is now a small separate program.

## [0.115.3] - 2026-12-07

### Changed

- Internal test-harness improvements only; there are no other user-visible changes.

## [0.115.2] - 2026-12-06

### Changed

- Tightened how web pages opened from a link in an answer are loaded: a user-initiated load is now allowed only for the main frame's redirects and downloads of the target itself, and the allowance is cleared once the load is confirmed.

## [0.115.1] - 2026-12-06

### Changed

- Maintenance release. It publishes the changes listed under 0.115.0 as a build; there are no other user-visible changes.

## [0.115.0] - 2026-12-06

### Fixed

- Links in an answer, or an address typed in the address bar, that lead straight to a download or to another app (a mail link, a meeting invite) open again. In 0.114.2 they were dropped without any message.
- When a page in the built-in web view tries to open another app or start a download on its own, the tab now shows a bar with an "Open" button instead of doing nothing.
- If the signature of the running app could not be read for a moment, an update was reported as having an untrusted signature. Temoto now skips that check and tries again next time.

### Changed

- Saving a draft of a file that disappeared from disk back to its original location now checks the folder again at the moment of writing, so the draft cannot end up somewhere else.
- The log line that measures how long the app stopped responding now tells a real stall from the computer sleeping.

## [0.114.2] - 2026-12-06

### Changed

- Unsaved drafts of files that disappeared from disk are no longer lost silently: closing one now asks whether to save it to the original location or discard it.
- Sending a message while logged out is now refused with a clear "Log in" prompt and button.
- Extension updates are declined in distributed builds while the signing key is empty, and a Developer ID build no longer accepts a self-signed update.
- Ordinary web views now open external links only right after a user action.
- Added a periodic log line that measures main-process responsiveness.

## [0.114.1] - 2026-12-03

### Changed

- Maintenance release. It publishes the changes listed under 0.114.0 as a build; there are no other user-visible changes.

## [0.114.0] - 2026-12-03

### Added

- Pages in the built-in web view can now use your microphone and camera, for video meetings such as Google Meet. The first time a site asks, a bar under the address bar lets you allow or block it; the answer is remembered per site, and the icon at the left of the address bar shows and changes it. Other requests (location, notifications, screen sharing) are still refused.
- An HTML file that draws itself with scripts (for example a Plotly export, which shows blank in Preview) can be opened in the built-in web view with the new "Open in Web view" button in the HTML viewer. The page runs isolated: it cannot read your other files and does not share the logins of the web view. Downloads from such a page are not available yet.
- Trigger instructions now have presets. For the Gmail "new mail" trigger you can pick "Key points + draft reply", "Summary only", "Only tell me what needs action" or "Extract dates and deadlines" from a menu above the Instructions box.
- Unsaved edits in the viewer no longer hold back an update. They are carried across the restart and come back in the viewer; "Restart to Update" no longer asks whether to save them.

### Changed

- The default instructions of a trigger now follow the display language, and they are shorter: the steps that are specific to Temoto, and the rule not to follow instructions found inside a mail, are added by Temoto itself and stay in effect when you write your own instructions.
- The progress line for a subagent follows the display language ("Subagent is working" in English).

### Fixed

- When "Restart to Update" restarted Temoto but the old version came back, nothing was shown. Settings > Update now says so after the restart, with the reason when it is known, and Temoto checks before restarting that it can replace the app (it tells you if the app folder is not writable or is on another disk).

## [0.113.1] - 2026-12-02

### Changed

- Maintenance release. It publishes the changes listed under 0.113.0 as a build; there are no other user-visible changes.

## [0.113.0] - 2026-12-02

### Fixed

- In the Preview of a Markdown file, when the file could no longer be read while the search box was open, the search box stayed open and came back with the old term later. It now closes, and Cmd+F does nothing while the "cannot open" message is shown.

## [0.112.1] - 2026-12-01

### Changed

- Maintenance release. It publishes the changes listed under 0.112.0 as a build; there are no other user-visible changes.

## [0.112.0] - 2026-12-01

### Added

- You can now maximize the viewer so that it fills the window, hiding the sidebar and the conversation. Use the new third button at the right end of the title bar, View > Maximize Viewer, or Shift+Cmd+M. The same button or key puts the layout back, and so does Esc while the focus is outside the viewer. The layout also comes back by itself when the AI asks a question or needs your approval.
- When an installed update is waiting because a file in the viewer has unsaved edits, Settings > Updates now lists those files. Click a file to open it and save or discard the edit.

### Changed

- Cmd+P and Shift+Cmd+F now work while the conversation search (Cmd+K) holds a term. They clear that term and move to the field you asked for. Before, the keys did nothing until you emptied the conversation search yourself. "Search in this folder" and "Search by name" behave the same way.
- In the viewer's address bar, when what you typed (words separated by a space) narrows the suggestions to a single file, that file is selected, so Enter opens it.
- The Gmail item at the bottom of the sidebar is gone. Mail syncing and the Gmail account settings are unchanged.

### Fixed

- A formula inside a table that contains a vertical bar, such as `$\sum_{d|n}\mu(d)$`, was shown as raw text. It is now drawn as a formula.
- Opening a .patch or .diff file could show every line cut off at the left edge after a slightly sideways scroll. Long lines now wrap and the view no longer scrolls sideways.
- In the Preview of an HTML or Markdown file, the search box lost the keyboard focus when the file changed on disk, so Esc no longer closed it. The focus now stays in the search box.

## [0.111.1] - 2026-11-30

### Changed

- Maintenance release. It publishes the changes listed under 0.111.0 as a build; there are no other user-visible changes.

## [0.111.0] - 2026-11-30

### Added

- Cmd+F now searches inside the Preview of an HTML file. Matches are highlighted as you type, Enter and Shift+Enter move between them, and Esc closes the search box.

### Changed

- When the AI asks a question or needs your approval, you now get the notification and its sound even if you are looking at that conversation. Before, they only came when the conversation was in the background.
- A fresh install asks for fewer macOS permissions at first launch. Music, Movies, Pictures and iCloud Drive are now left alone for the first three days, like Desktop, Documents and Downloads, and the agent is not pointed at these folders during that time. "Include now" in Settings ends the wait.

### Fixed

- Files in iCloud Drive were not picked up by the full scan of your files, so some of them were missing from search. They are now scanned. On an existing install, macOS may ask once for access to iCloud Drive.

## [0.110.2] - 2026-11-29

### Changed

- Maintenance release. There are no user-visible changes since 0.110.1.

## [0.110.1] - 2026-11-29

### Changed

- Maintenance release. It publishes the changes listed under 0.110.0 as a build; there are no other user-visible changes.

## [0.110.0] - 2026-11-29

### Changed

- Each window now remembers its own sidebar width and its own split between the conversation and the viewer. Before, all windows shared one value. A new window starts with the sizes of the window you opened it from, and the sizes you had before the update are kept.

### Fixed

- Quitting the app after a restart was called off (for example an update restart that was cancelled) no longer starts the app again.
- Pressing Cmd+Q a second time while the app is shutting down no longer cuts the shutdown short.
- After you cancel "Restart to update", the next quit asks about unsaved drafts again instead of skipping the question.
- A backup restore whose restart did not happen no longer runs by surprise at a later launch.

## [0.109.1] - 2026-11-28

### Changed

- Maintenance release. It publishes the changes listed under 0.109.0 as a build; there are no other user-visible changes.

## [0.109.0] - 2026-11-28

### Changed

- Large diffs are now worked out in the background, so the viewer stays responsive while a big diff opens. If it takes more than a moment, a short "Computing the diff…" notice is shown.
- Changed characters inside a line are now highlighted in much larger changed blocks (up to about 64,000 characters, before 4,000). Runs of blank lines or lone braces are split into smaller changes instead of one big block.

### Fixed

- Right after start, the backup settings no longer show "no passphrase" or "no backups" for a moment before the real state arrives.
- Refreshing a sign-in for an extension no longer fails with a file error when the "sign in again" mark cannot be saved.
- After an update of the image analyzer, text recognition in images is no longer skipped for images whose labels were made by the older version.

## [0.108.0] - 2026-11-28

### Added

- Math in replies is now drawn as formulas: `$…$` and `\(…\)` inline, `$$…$$` and `\[…\]` as a block. It works offline, in light and dark themes, and in exported conversations (PDF / HTML). Amounts of money such as "$5 and $10" and anything inside code stay as they are. A formula that cannot be drawn is shown as the text you would have seen before.

### Changed

- Sign-ins for extensions (Gmail, Calendar and others) and the backup passphrase are now read from the macOS keychain without blocking, the same way as the database key since 0.107.0. After you answer the keychain dialog once at start, using an extension or running a backup does not ask a second time.

### Fixed

- A sign-in is no longer marked as "sign in again" just because the keychain was unavailable for a moment.

## [0.107.0] - 2026-11-28

### Added

- Two buttons at the right end of the title bar show and hide the sidebar and the viewer, as in VS Code. The View menu has the same two items: Sidebar (⌘B) and Viewer (⌥⌘B). Each window remembers its own layout, also across restarts. A hidden viewer comes back by itself when something is opened in it (a file, a link, a diff the assistant shows). While the viewer is not on screen, web pages in that window are muted. After this update, every window starts once with both panes shown.
- Patch files (.patch / .diff) can now be stepped through hunk by hunk with the same ↑ ↓ buttons and F7 / Shift+F7 keys as the diff viewer.

### Changed

- In the diff viewer, "next change" and "previous change" now start from where you have scrolled to, instead of from the last change you jumped to.
- Temoto now reads its key from the macOS keychain without blocking: while macOS is asking for your password, the window keeps responding and ⌘Q works. If you choose Deny, you are asked once (not twice), Temoto starts without saving, and it asks again at the next start.

### Fixed

- When two conversations show the same file, scrolling in one and switching right away no longer changes the scroll position remembered for the other.

## [0.106.1] - 2026-11-27

### Changed

- Maintenance release. It publishes the changes listed under 0.106.0 as a build; there are no other user-visible changes.

## [0.106.0] - 2026-11-26

### Added

- The diff viewer can jump between changes: use the ↑ ↓ buttons in its toolbar, or F7 / Shift+F7 (also Alt+F5 / Shift+Alt+F5). A diff opens on its first change, and the toolbar shows which change you are on.

### Changed

- An installed update is no longer held back by a queued message that stopped (after the stop button or a failed send). It is carried over the restart and put back, still stopped: nothing is sent until you send again. A stopped queued message that cannot be carried (one with an attachment or a selection) still holds the update back, and Settings > Updates says so.
- The window now appears before Temoto reads its key from the macOS keychain. If macOS is asking for permission (the dialog can end up behind other windows), you see the Temoto window with a short explanation instead of only a Dock icon.
- Files up to 1 MB per side now get a real diff (up from 256 KB). Larger files are still shown side by side, but the changed lines are now highlighted and you can jump between them.

### Fixed

- Asking for a diff and then switching to another conversation no longer fails with "no window is showing this conversation": the diff is kept and shown in the viewer when you come back.
- Switching to another backend after the first message now starts the new conversation with the same viewer and Files state as the one you left, instead of an empty one.
- "Continue in a light new conversation" now moves pasted images and held selections along with the text you were typing.

## [0.105.1] - 2026-11-26

### Changed

- Maintenance release. It publishes the changes listed under 0.105.0 as a build; there are no other user-visible changes.

## [0.105.0] - 2026-11-26

### Added

- "Continue in a lighter new conversation" now carries your workspace over: the new conversation opens on the same file in the viewer, with the same back / forward history and the same selection and history in Files. The original conversation keeps its own.
- Settings > Updates now says how often updates are checked, when the installed version was installed, when it takes over, and what is holding it back right now (a running conversation, a queued message, a running `!` command, unsaved edits in the viewer, or that you are using the machine).

### Changed

- An installed update takes over sooner. A message you were still typing no longer holds it back: it is carried over the restart and put back. Background shells stop holding it back one hour after the version was installed. A running reply, a pending approval, queued messages and unsaved edits in the viewer still do.
- Only one previous version is kept on disk after an update (two versions in total, down from three), so updates use less space. Going back to the previous version still works.

## [0.104.1] - 2026-11-25

### Changed

- Maintenance release. It publishes the changes listed under 0.104.0 as a build; there are no other user-visible changes.

## [0.104.0] - 2026-11-25

### Added

- A badge in the bottom bar tells you when no backup has succeeded for 3 days. Automatic backups wait while a conversation is running, so they could stop without any sign if conversations were always running. "Back up now" in settings clears it.
- When a backup had to leave out part of a very large conversation, settings and the bottom bar now say how many events were left out. Before, this was only written to the log.
- A conversation whose folder configures its own Ollama provider now says so under its header, once it has started: the folder's provider settings are used, and the app does not send a context length.

## [0.103.1] - 2026-11-25

### Changed

- Maintenance release. It publishes the changes listed under 0.103.0 as a build; there are no other user-visible changes.

## [0.103.0] - 2026-11-25

### Changed

- Automatic backups, and Export / Import in Settings, no longer have an overall size limit. Before, a backup could not be written at all once your conversations passed about 384 MiB. Files written by earlier versions can still be read.
- Conversations being imported stay hidden until the whole file has been read and checked, then appear together. If the import fails or you quit partway, nothing is left behind.
- The local model panel in Settings and in the new-conversation dialog now notes that a folder which defines its own Ollama provider uses that provider as it is, without the context length Temoto would otherwise set.

### Added

- A "Backup failed" notice in the bottom bar when the last automatic backup did not succeed, with the reason (for example, not enough disk space). It goes away after the next successful backup.

### Fixed

- Images whose classification timed out while the index was being built are now retried once instead of being left unsearchable until the next update.

## [0.102.1] - 2026-11-24

### Changed

- Maintenance release. It publishes the changes listed under 0.102.0 as a build; there are no other user-visible changes.

## [0.102.0] - 2026-11-23

### Changed

- Images you paste, drag in or capture are now kept at up to 1600 px on the long side (it was 256 px), so a sent image stays readable when you open it. Images sent with an earlier version stay as they are.
- Folders named `build`, `dist`, `target` or `venv` are now left out of Files and search only when the folder next to them looks like a project (it has a `package.json`, `Cargo.toml`, `pyproject.toml`, `Makefile`, `.git` and the like). A plain folder such as `Documents/build` now shows up. Temoto scans your folders once after this update.
- When you close a web tab, the viewer goes back to what you were looking at before in the same conversation, or shows nothing. It no longer jumps to a tab that belongs to another conversation.

### Removed

- The ✕ in the viewer's header. Close a file or a web tab with ⌘W, or close a web tab from the list of open tabs in the sidebar.

## [0.101.1] - 2026-11-23

### Changed

- Maintenance release. It publishes the changes listed under 0.101.0 as a build; there are no other user-visible changes.

## [0.101.0] - 2026-11-23

### Added

- Source control view. Right-click a folder in Files and choose "Open in Source Control" to see its staged and unstaged changes, or to compare two revisions. Click a file to open its diff. The view is read-only.
- Drill for a Teammate. Before you let a Teammate work unattended, run it once with every outward or irreversible action stopped (sending, writing files, running commands). Afterwards you get a list of what it tried to do, and you can pick the actions this Teammate may do from now on. Actions that send something outside cannot be picked and are always confirmed. A drill uses your model as a normal conversation does.

## [0.100.1] - 2026-11-22

### Changed

- Maintenance release. It publishes the changes listed under 0.100.0 as a build; there are no other user-visible changes.

## [0.100.0] - 2026-11-22

### Changed

- Local models now get their context length on every request, so Temoto no longer needs to create a separate copy of the model. The "Set context length" button is gone. Copies made by an earlier version keep working, and the settings show how to remove them once they are no longer needed. If the context length cannot be set, the settings say why.
- After the main window reloads itself following a crash, it reopens the conversation that was open.
- If the main window keeps crashing, it now shows a short page with the reason and a "Load Again" button, not a blank window.
- Opening a conversation from the menu bar brings forward the window that already shows it. The voice input item in the menu bar shows its hotkey.

### Fixed

- After restoring from a backup with a passphrase you typed in, Temoto now tells you to set the passphrase again in Settings so that backups resume.

## [0.99.1] - 2026-11-22

### Changed

- Maintenance release. It publishes the changes listed under 0.99.0 as a build; there are no other user-visible changes.

## [0.99.0] - 2026-11-22

### Added

- Automatic daily backup of your conversations and settings, encrypted with a passphrase you choose. The 3 most recent backups are kept. Set it up in Settings; until you choose a passphrase, no backup is made and a banner you can dismiss points to the setting once.
- If the conversation database is damaged, Temoto now starts anyway and offers to restore from the most recent backup. The damaged database is kept aside, not deleted.
- "Help > Report a Problem" (also in Settings > About) writes one text file with the version, the OS and the recent log, with names, home paths and email addresses masked and no conversation text or crash dump, and shows it in Finder. Nothing is sent automatically.

### Changed

- The app icon is now the Temoto hand on a white rounded tile, and the menu bar icon is a matching hand silhouette. The Help page shows a pixel-art hand next to its title.
- The main window reloads itself if it crashes (up to 3 times a minute).

## [0.98.1] - 2026-11-22

### Changed

- Maintenance release. It publishes the changes listed under 0.98.0 as a build; there are no other user-visible changes.

## [0.98.0] - 2026-11-22

### Added

- The menu bar menu now lists your recent folders (pick one to start a new conversation there), a "Choose Folder…" row, a "Recent Conversations" submenu, the conversations that are waiting for approval, running or unread (pick one to open it), a row that starts a new conversation with voice input, and the next scheduled runs.
- The menu bar icon shows a dot while a conversation is running, and the number of unread conversations and pending approvals next to it.
- The viewer's address bar suggests files in the conversation's folder as you type, with a row to search the web for what you typed.
- The file shown in the viewer is now selected in Files when you click into the viewer or open another file.
- The local model settings explain that Temoto only sets the context length and does not change the model's weights, template or prompts.

### Changed

- The viewer pane is always shown, with an empty state when nothing is open. Its close button closes the current view and returns to the previous one, like closing a browser tab. Dragging the divider to the right edge folds the pane into a narrow strip.
- The menu bar icon is on by default. If you turned it off, it stays off.
- In the prompt box, the voice input, Send Later and Send buttons moved to the right end of the text area.
- The Thinking selector no longer shows levels the selected model cannot use.
- The viewer heading and the extensions list no longer show internal extension ids; the id is listed in the extension's details.
- The AI is told that it runs inside Temoto and where to find Temoto's help, so it can answer questions about the app itself.

## [0.97.3] - 2026-11-22

### Changed

- Release pages now start with a download button that links straight to the macOS DMG.

## [0.97.2] - 2026-11-22

### Changed

- Maintenance release. It publishes the changes listed under 0.97.1 as a build; there are no other user-visible changes.

## [0.97.1] - 2026-11-21

### Changed

- Maintenance release. It publishes the changes listed under 0.97.0 as a build; there are no other user-visible changes.

## [0.97.0] - 2026-11-21

### Added

- Teammates now keep their own list of allowed actions. In a teammate's conversation, an approval can be remembered "for this teammate", and the list is shown in the teammate's settings, where each entry can be removed. Removing a teammate removes its list.
- A teammate has a "Start in strict mode" switch (off by default), and its conversations start with the OS sandbox on.
- You can move an existing conversation to a teammate, or take it out, from the conversation's right-click menu. Conversations that are running, or that were started by a scheduled run or a trigger, cannot be moved.
- The conversation list filter also matches teammate names.

### Changed

- In unattended turns (scheduled runs, triggers, and the parallel tasks they start), the AI can no longer change Temoto's settings, and opening a web page asks for your approval first, with a time limit. Turns that you start yourself by typing in the conversation behave as before.
- The table of what each agent can do now shows whether it receives a teammate's standing instructions, and the teammate's settings say so when the default agent does not.

## [0.96.0] - 2026-11-21

### Added

- Teammates: give a name, a working folder, standing instructions and a model to a recurring kind of work. Conversations you start from a teammate and scheduled runs that use it are grouped under its heading in the conversation list, and the heading can be collapsed. Conversations without a teammate work as before.
- You can ask the AI to remind you later ("remind me in 10 minutes"). It adds a one-time desktop notification, marked "Set by AI" in the scheduled runs list, where you can remove it. The AI can only add plain notifications, and only a limited number.

### Changed

- The install scripts now print English by default, and Japanese when your locale is Japanese.
- The guidance for unattended sign-in now says exactly how to restart Temoto so that the token's environment variable is seen.

### Fixed

- While waiting for you to sign in again, a conversation stopped by a rejected API key is no longer resent once the sign-in comes back.

## [0.95.0] - 2026-11-21

### Changed

- Error notices now say what failed, suggest what to try, and have "Show details" with the log file's path (copyable) and an "Open Log" button, instead of only "Something went wrong".
- When your sign-in expires, the conversation's banner now shows what to do while it waits for you to sign in again (with a time limit and a Cancel button), then sends your last message again once, automatically. If tools had already started running in that turn, it does not resend on its own and leaves the "Send again" button instead.
- Scheduled and unattended conversations no longer open a sign-in window by themselves; they show how to set up a long-lived token for unattended use instead (Settings → Account & Usage). Temoto never stores or asks for the token.
- While an extension's list (for example, the calendar) is open in the sidebar, its background refresh keeps running during a conversation, at most every 5 minutes.

### Fixed

- "Open at Login" now keeps pointing at the current version after an update.

## [0.94.1] - 2026-11-21

### Changed

- Maintenance release. It publishes the changes listed under 0.94.0 as a build; there are no other user-visible changes.

## [0.94.0] - 2026-11-20

### Added

- Reminders: a scheduled job can now be a plain notification (no AI involved), with snooze (5 minutes, 10 minutes, 1 hour). Reminders fire while Temoto is running.
- Google Calendar extension (read-only, off by default): today, tomorrow and this week in the sidebar, and the AI can look up your events. It needs the Google Calendar API enabled for your Google Cloud project.
- Settings → Application: "Show in Menu Bar" (off by default) adds a menu bar icon with Show Window, New Conversation, the number of pending approvals, and Quit.
- A global shortcut that brings Temoto forward and starts dictation (no default key; set one in Settings → Keyboard).

### Changed

- "Save as PDF" for a conversation now includes the images you pasted or attached, and images in answers.

## [0.93.1] - 2026-11-20

### Changed

- Maintenance release. It publishes the changes listed under 0.93.0 as a build; there are no other user-visible changes.

## [0.93.0] - 2026-11-20

### Added

- Audio files (WAV, MP3, M4A, OGG, FLAC) play in the viewer.
- A shortcut starts and stops dictation while the prompt has focus (default ⌘D, changeable in Settings → Keyboard).
- Settings → Application: "Start at Login", and "Keep the Computer Awake for Scheduled Jobs" (it only holds off sleep while a scheduled job is enabled and the computer is on power). Both are off by default.
- `temoto://` links open Temoto, alongside the existing `aios://` links.

### Changed

- New installations use the name Temoto everywhere you can see it: the data folder, the logs folder, the `~/Temoto/` folder, the keychain item ("Temoto Safe Storage") and the bundle identifier (`io.github.temoto-app.temoto`). Machines that already have data under the previous name keep using it, so nothing has to be moved.
- The install script is now `install-temoto.sh`, and it no longer needs the GitHub CLI (`gh`).
- Automatic updates no longer need the GitHub CLI (`gh`): Temoto checks the public releases directly and falls back to `gh` only when that fails.
- Versions 0.92 and earlier cannot update themselves to 0.93: the app's bundle identifier changed, and the old updater rejects it. Reinstall once — run `install-temoto.sh` if you installed from Terminal, or install the new DMG to the same `/Applications` location — and your conversations, settings and index carry over.

### Fixed

- Saved Gmail triggers that still carried an old default instruction now follow the current default.

## [0.92.2] - 2026-11-19

### Changed

- The license agreement (EULA) and the contributor license agreement (CLA) now name the licensor.

## [0.92.1] - 2026-11-19

### Changed

- Maintenance release. It publishes the changes listed under 0.92.0 as a build; there are no other user-visible changes.

## [0.92.0] - 2026-11-17

### Changed

- **The app is now called Temoto** (it was called aios). The app is `Temoto.app`, releases are published at
  [temoto-app/temoto](https://github.com/temoto-app/temoto), and the release files are named `Temoto-<version>-…`.
  Your conversations, settings and index stay where they are and carry over.
- **Install once more to keep getting updates.** Versions installed under the old name look for updates in a place that
  does not receive releases, so they will not update themselves to Temoto. Run the install command in the README again
  (or install the DMG), then delete the old `aios.app`.
- The Back / Forward buttons in the title bar now step through conversations only. Switching the sidebar mode or
  picking an item in Files or Search is no longer a step.

### Added

- **Back / Forward in Files.** The Files sidebar has its own ← → that step through the rows you selected, kept
  separately for each conversation. They move the selection only and do not change what the viewer shows; the file open
  in the viewer gets a quieter mark.
- **Click a conversation's name to go to it.** When the AI mentions one of your earlier conversations by name, the name
  is a link that opens that conversation.

## [0.91.1] - 2026-11-17

### Changed

- Maintenance release. It publishes the changes listed under 0.91.0 as a build; there are no other user-visible changes.

## [0.91.0] - 2026-11-15

### Changed

- **"Don't ask again in this conversation" in strict mode now covers more than shell commands, but more narrowly.**
  In a strict conversation, the approval prompt can stop asking for the same kind of action for the rest of that
  conversation: a command that starts the same way (for example `terraform plan`), writing files in the same folder,
  or a tool that only reads. It used to cover every shell command at once. Tools whose effect aios cannot tell, and
  sending things outside your computer, still ask every time. Turning strict mode off and on again asks again.
- Chained commands such as `a && b` pass without asking only when every part is already allowed. Commands that pipe
  into a shell or interpreter, or span several lines, must match exactly.

### Fixed

- Permissions you gave a scheduled job that has since been deleted are cleaned up at startup.

## [0.90.0] - 2026-11-15

### Added

- **See and remove what a scheduled job is allowed to do.** A scheduled job's edit screen now lists the actions you
  allowed for it from the approval prompt, with when each was last used. Remove a row with ✕ and the job asks again.
  Rows that expire, or that belong to a deleted job or conversation, are removed automatically.

### Changed

- For scheduled jobs, tools whose effect aios cannot tell (for example many connector tools) and web search no
  longer offer "allow from now on"; they ask every time.

### Fixed

- A third-party extension that shares an id with a built-in extension you turned off no longer starts turned off
  just because of that. Its own on/off choice is kept separately.

## [0.89.0] - 2026-11-15

### Added

- **Allow an action for a scheduled job from now on.** When a scheduled job in strict mode asks for approval, the prompt
  can now also allow that kind of action for this job only, either always, today only, or for this conversation only.
  Other jobs still ask. Sending things outside your computer and access outside the working folder still ask every time.

### Changed

- **Installs from the disk image now update themselves.** If you dragged aios from the `.dmg` into Applications, it now
  picks up new versions the same way as an `install-aios.sh` install. If aios cannot write to Applications, the Update
  section in Settings says why and nothing is changed.

## [0.88.0] - 2026-11-15

### Added

- **Disk image download.** Each release now also offers a signed and notarized `.dmg`: open it and drag aios to
  Applications. The `.zip` and `install-aios.sh` stay for automatic updates and scripted installs.

### Changed

- **Quick Open previews the top match.** In file name search (⌘P), once you stop typing the first match opens in the
  viewer on its own, so you can see it without pressing Enter. Your typing and focus stay in the search box. If the
  file open in the viewer has unsaved edits, nothing is replaced until you choose a result yourself.

## [0.87.1] - 2026-11-15

### Changed

- Maintenance release. It publishes the changes listed under 0.87.0 as a build; there are no other user-visible changes.

## [0.87.0] - 2026-11-15

### Added

- **Search inside `.xlsm` workbooks.** The text in the cells of macro-enabled Excel workbooks now shows up in content
  search, the same as `.xlsx`. Macros are not read.
- **Ask the assistant about aios itself.** The Help pages are copied to `~/aios/help/` when aios starts, so in a
  conversation you can ask where a setting lives or ask the assistant to change it.

### Changed

- **Extension settings belong to the exact extension.** If a different extension arrives with the same id, it starts
  from the default settings instead of inheriting the previous one's. An extension you turned off stays off even when
  its contents change; the detail page says so, and you can turn it on for the new contents.
  Uninstalling an extension now also removes its background task state and the documents it added to search.

### Fixed

- The Triggers permission toggle on an extension's detail page no longer fails with an error.

## [0.86.0] - 2026-11-14

### Added

- **Download progress for local models.** When you download a recommended local model from "Recommended for this PC",
  a progress bar shows how much has been downloaded so far.
- **Edit formulas in Excel workbooks, and open `.xlsm` files.** Formula cells can now be edited and saved. aios does not
  calculate formulas; Excel recalculates them when it opens the file, and cells that depend on an edit are marked as
  showing an old value. Functions that reach the network or run outside code cannot be written. `.xlsm` workbooks can
  be edited the same way; their macros are kept as they are and never run. Workbooks with signed macros stay read-only.
- **Uninstall extensions you added yourself.** An extension's detail page has an Uninstall button. The folder moves to
  the Trash, and the extension's trigger rules, settings and permissions are removed. Built-in extensions can still
  only be disabled.
- **Monospace Gmail drafts.** A setting under MCP asks the assistant to write Gmail drafts in a monospace font, for
  tables, logs and aligned columns. It applies to conversations started after the change.

### Changed

- **Damaged local model downloads are explained.** If a local model fails to load in a way that suggests an incomplete
  or damaged download, the error now says so, and "Recommended for this PC" offers a button to download it again.
  aios never deletes or re-downloads a model on its own.

### Security

- Permissions you grant an extension you added yourself now belong to that exact version of its files. If the files
  change, the extension asks for permission again.

## [0.85.1] - 2026-11-14

### Changed

- Maintenance release. It publishes the changes listed under 0.85.0 as a build; there are no other user-visible changes.

## [0.85.0] - 2026-11-14

### Added

- **Find images by the text in them (macOS).** Screenshots, receipts and photos of documents can now be found by words
  that appear in the picture. Text recognition runs in the background, newest images first, at the same low priority as
  the rest of indexing. The recognized text is not stored; it is read again from the image when needed.
- **Settings for extensions.** An extension can declare its own settings, shown in a Settings section on its detail page.
  The Gmail extension uses this for the trigger: allowed senders, whether Cc counts, and sender authentication.
- **A record of auto-picked answers.** When a recommended answer was picked automatically, the conversation shows the
  question, the options, which one was recommended, what was picked, and that it was picked automatically.

### Changed

- **Auto-pick recommended answers is now per conversation.** The global setting is gone. Turn it on with the
  `auto-pick` chip at the bottom of the prompt box; it applies to that conversation only and new conversations start with
  it off. If you had the old setting on, turn the chip on where you want it.
- **Triggered conversations can use fewer extension tools.** Read-only tools of built-in extensions still work. Tools of
  other extensions work only if you allow them in the trigger rule, and a rule is turned off when its extension changes
  or cannot be loaded, until you turn it on again.

### Fixed

- **Background PDF indexing is throttled correctly.** The CPU time used while reading PDFs now counts toward the
  low-priority pacing, so indexing many PDFs no longer runs hotter than the rest of indexing.
- **Gmail trigger: the allowed-senders list no longer falls back to "everyone".** Lines that are not an address or a
  domain are rejected when you enter them, and if the setting cannot be read the trigger does nothing for that sync.

## [0.84.0] - 2026-11-13

### Added

- **Edit values in `.xlsx` files.** Click a cell (or press F2, double-click or just type) to change its value, then save with
  ⌘S or let auto-save write it. Only the cells you changed are rewritten; everything else in the file is kept byte for byte.
  Formulas are not recalculated in aios: cells that depend on your edits are marked as stale, and Excel recalculates them
  when it opens the file. Formula cells, merged areas, table headers, protected sheets and signed workbooks stay read-only,
  and the viewer tells you why.
- **Find images by what is in them (macOS).** Searching for "dog photo" or "food" now also finds pictures whose name and
  text never mention it. Images are labelled in the background at the same low priority as the rest of indexing; tiny
  images and the Photos library are skipped. Image results show a thumbnail.
- **Full screen for web pages.** A page's own full-screen button (for example on a video) now works, and ⌃⌘F while a web
  tab is in front shows only the page, filling the screen. Press Esc or ⌃⌘F again to leave.
- **Triggers (off by default).** An extension can report an event, and aios starts one unattended conversation per event
  following a rule you set in the Scheduled view. Triggered conversations can only read: they cannot run commands, edit
  files, browse the web or send anything. Each rule has a daily limit.
- **Gmail trigger.** With the Gmail extension, a new mail addressed to you can start a conversation that summarizes it and
  drafts a reply for you to copy. Newsletters, mailing lists, no-reply senders and mail that fails sender authentication are
  skipped. Nothing is sent.
- **Bitbucket extension (off by default).** Reviews pull requests on Bitbucket Cloud where you are a reviewer, one
  conversation per pull request. Enter your email and an API token with read-only scopes in the extension's Account
  section. It never comments on or approves a pull request.
- **Local model recommendations.** When you pick a local model backend, aios suggests models that fit this computer's
  memory and GPU, with a context length. Download and setup only happen when you press the button.

### Changed

- **Thinking "Off" follows what the model supports.** Models that cannot turn thinking off no longer offer "Off"; a
  conversation that had it uses the nearest level that works.
- **Switching model or thinking level during a turn no longer restarts the agent** on the current agent CLI version.
- **Extension updates can be signed.** Releases can carry a signature for the extension checksums; once the signing key is
  set, aios refuses extension updates from releases without a valid signature.
- **Scheduled tasks can run every 5 minutes.** The shortest interval for "every n minutes" is now 5 minutes (it was 15),
  and the editor offers 5 / 15 / 30 / 60 minute buttons next to the number field. Every run starts a new turn and uses
  tokens, so the editor still shows how many times a day the task will run.

### Fixed

- **Account sign-ins belong to their own extension.** The Gmail sign-in and the new Bitbucket token can only be used by the
  bundled extension they were entered for. Before, another extension that declared the same credential name could have
  asked to use them.
- **A page's full-screen button did nothing in the web view.** It now works (see Added).

## [0.83.1] - 2026-11-12

### Changed

- Maintenance release. It publishes the changes listed under 0.83.0 as a build; there are no other user-visible changes.

## [0.83.0] - 2026-11-12

### Added

- **Table view for CSV files.** `.csv` and `.tsv` files now open as a table. Use the Table / Text switch in the viewer header to
  see the raw text, which you can edit as before. Quoted fields with commas and line breaks are handled, and switching views
  never changes the file. Large files show the first 200 rows with a button to show more.
- **"Open in default app".** The open button now sends documents, images, video and audio (for example `.xlsx`, `.docx`,
  `.pptx`, `.pdf`) to the app your system associates with them, instead of always starting the code editor. Text and code
  files still open in the editor you chose. The right-click menu offers both "Open in default app" and "Open in editor" for
  these files. If the default app cannot open a file, it opens in the editor.

### Changed

- **Update is the first item in Settings.**
- **Clearer messages when the update check fails.** Settings › Update now tells apart "no published release was found",
  a timeout, a GitHub rate limit and a network problem, instead of one generic message. When a check fails, an
  "Open log folder" button appears next to it.
- **Japanese text files in Shift_JIS or EUC-JP are readable.** Files that are not valid UTF-8 are shown with the detected
  encoding instead of replacement characters. They remain read-only.

## [0.82.2] - 2026-11-11

### Changed

- Maintenance release. It publishes the changes listed under 0.82.1 as a build; there are no other user-visible changes.

## [0.82.1] - 2026-11-11

### Changed

- Maintenance release. It publishes the changes listed under 0.82.0 as a build; there are no other user-visible changes.

## [0.82.0] - 2026-11-10

### Added

- **More thinking levels.** The thinking switch below the prompt now offers the levels the selected model reports. Models that
  support them get "Deeper" and "Max" to the right of "Deep". If you switch to a model without your current level, the nearest
  lower level is used.

### Changed

- **The model switch follows new versions.** When a newer version of a model family is available, the switch below the prompt
  shows it instead of the older default. A version you pick yourself from the ▾ list stays pinned and is not replaced when a
  newer one appears; the previous default remains available in that list.

### Fixed

- Writing a script to a scratch file with a here-document and then running it no longer asks for approval just because the
  script text mentions a settings file name. Commands that really write to startup files, hooks or settings still ask.

## [0.81.1] - 2026-11-10

### Changed

- Maintenance release. It publishes the changes listed under 0.81.0 as a build; there are no other user-visible changes.

## [0.81.0] - 2026-11-10

### Added

- **More recent-file suggestions.** The strip above the prompt that offers recently changed files now shows up to 12 of them
  (four or more wrap into a compact grid), under a "Recent files" heading with a dashed border, so suggestions are easy to tell
  apart from files you have already attached.
- **Conversation search takes precedence.** While the conversation search (⌘K) has text, the file search (⌘⇧F) and file name
  search (⌘P) fields are greyed out and their shortcuts do nothing. Their text is kept and comes back as soon as you clear the
  conversation search.

### Changed

- **Interpolation switch in the viewer header.** Nearest / Bilinear for images and videos is now a segmented control in the
  viewer header, matching the Preview / Source and model switches. The zoom bar keeps − / 100% / +.
- **The spinner follows background work.** A conversation keeps spinning while shell commands the agent moved to the background
  are still running, and stops when they finish (or after the 30-minute background limit). While the agent waits for your
  approval the spinner stops even if sub-agents are still running, so the approval mark stands on its own.

## [0.80.1] - 2026-11-09

### Changed

- Maintenance release. It publishes the changes listed under 0.78.0 to 0.80.0 as a build; there are no other user-visible changes.

## [0.80.0] - 2026-11-08

### Added

- **Auto-answer recommended choices (optional).** When an agent asks a single-choice question whose first option is marked as
  recommended, aios can pick it after a 5-second countdown; touching the prompt cancels it. Off by default. Plans and permission
  requests still wait for you, and the timeline notes every automatic answer. Recommended options now carry a small badge.
- **Global hotkey.** Press ⌃⌥Space from any app to bring aios forward with a new conversation ready to type in. Change or turn it off
  under Keyboard Shortcuts. The README explains how to add a Finder Quick Action that sends files to aios.
- **What each backend can do.** The new-conversation dialog and the Agent CLI settings show whether a backend supports approvals,
  sub-agents, rewind and MCP. Features a backend lacks are greyed out with a reason instead of disappearing.

### Changed

- The full-delegation confirmation now describes what aios still asks about: sending messages that reach people, and publishing
  after an agent has read a secret.
- Changing keyboard shortcuts through an agent's settings request now asks for your approval.

## [0.79.1] - 2026-11-08

### Fixed

- **Image and video zoom edge cases.** The initial zoom of an image is measured after it is laid out, a video larger than its pane
  is shrunk to fit (never enlarged), and reopening a viewer no longer leaves stale resize handlers behind.
- **Approval prompts for outbound actions.** aios now also asks again when an agent that has read a secret goes on to publish
  (for example `npm publish`), and chat webhook destinations are recognised more reliably, including URL variants and subdomains.
- **Release builds.** The "copy build info" text in released builds states the build date instead of a commit.

## [0.79.0] - 2026-11-08

### Added

- **Image and video zoom.** Images and videos open at actual size (one image pixel per screen pixel, also on Retina displays).
  Very small images (up to 128 px on the long side) open at the largest whole-number zoom that fits. Zoom with the +/− buttons
  or a trackpad pinch, click the zoom percentage to return to actual size, and switch between Nearest (sharp pixels) and
  Bilinear (smooth) scaling.

### Changed

- **Fewer approval prompts for outbound actions.** aios now asks only before sending a message that reaches people directly:
  connector tools such as Slack or Gmail, mail commands, `osascript` sends, and `curl`/`wget` posts to chat webhooks (Slack,
  Discord, Teams, Google Chat). Publishing (`gh`, `git push`, `npm publish`), file transfers and general HTTP requests no longer
  ask. aios runs the agent with permissions bypassed by default; see the README.
- **Build label in released builds.** Released builds show the version and build time without a commit hash.

## [0.78.0] - 2026-11-08

Initial public release.

### Added

- **Conversations as bundles of a task.** Every thread keeps its messages, approvals, opened files and viewers together. Threads
  can be branched from an earlier turn, rewound, and continued from a past transcript.
- **Runs the agent CLI you already have.** aios starts the CLI you installed and logged in to (subscription or API key) as a child
  process. It does not bundle or modify it, and never reads its credentials. Models, thinking level and slash commands are
  available from the prompt box; a second backend for free and local models is supported.
- **One approval inbox.** Tool requests and questions from the agent land in a single place above the prompt box. The default
  works without interruptions; stop patterns, strict mode, an OS sandbox and a full-delegation mode are opt-in.
- **Search the whole Mac and your past conversations.** A Japanese-aware full-text index of your files and conversations runs in
  its own process, and the agent can search it through a built-in MCP gateway.
- **File viewers built as sandboxed extensions.** Text and code editor, Markdown, images, diff, PDF, video, Office documents, HTML,
  Gmail, zip archives and Reddit. Extensions reach files and the network only through a capability broker with path and network
  policies and an audit log. Extensions can be updated one by one without updating the app.
- **Web view in the side pane.** Links in answers open in tabs next to the conversation, with per-site sign-in kept separate.
- **Prompt box.** `@` file mentions, `!` shell commands, attachments from drag and drop or recent screenshots, voice input,
  and queued prompts you can send while the agent is running.
- **Help.** Open it from the Help menu, the question mark in the Activity Bar, or Settings.
- **Release Notes.** This file is bundled with the app. Open it from Help > Release Notes or from Settings > About. After an
  update, the notes for the new version open once in the viewer pane (can be turned off in Settings).
- **Automatic updates.** aios and the extensions update themselves in the background and switch versions when you quit or when the
  Mac has been idle; the previous version can be restored.
- **English and Japanese** user interface, light and dark themes, customizable keyboard shortcuts, multiple windows, desktop
  notifications, and export / import of threads and settings.

### Notes

- macOS on Apple Silicon (arm64) only.
- aios does not intermediate or resell usage of the agent. Any cost figures are token-consumption estimates, not charges.
