# BC assistant: install on Mac

For Chrome on a Mac. Takes about 5 minutes.

## Install

1. Unzip `bc-assistant-<version>.zip`. You get a folder named `bc-assistant`.
2. Move `bc-assistant` to your home folder: in Finder, **Go** → **Home** (the folder with your user name). **Don't delete it, and if you have to move it, see "Move the folder" below:** Chrome loads the plugin from this folder. Not Documents, Desktop or Downloads: macOS may sync them to iCloud or block Chrome from reading them, and the plugin stops working.
3. In Chrome, open `chrome://extensions`.
4. Turn on **Developer mode** (top right).
5. Click **Load unpacked** and select the `bc-assistant` folder in your home folder.
6. A tab opens: "BC assistant: how to avoid awkward moments". Read it, it's short.
7. Pin the icon: click the **Extensions** icon (puzzle piece) in the Chrome toolbar, then the **pin** next to **BC assistant**. You turn the assistant on with this icon.
8. Reload any Google Meet tabs that are already open.

Check: open a Google Meet call, click the BC icon. The menu says what to do next.

## Before your first call

1. On the "how to avoid awkward moments" tab, click **Allow microphone**. Chrome asks: choose **Allow while visiting the site**. The assistant hears you only with the microphone allowed.
2. Enter the AssemblyAI key. You get it in the letter from the owner. Click the BC icon → **Settings**, paste the key into **AssemblyAI key** and click **Save**. The page then shows the last 4 characters of the key.

Saved calls: the BC icon → **Saved calls**. The assistant saves the text of your calls on this computer, in the plugin; it is never sent anywhere. Don't open this page while you share your screen.

**Don't forward the key to anyone.** The key is paid for from one shared account. If it leaks, tell the owner: they replace it.

Use headphones on calls: without them the assistant may mix up who is speaking.

## Update

**One-time step when updating from 0.4.0 or earlier.** Version 0.5.0 gives the plugin a permanent ID, so Chrome treats it as a new plugin and forgets the old settings. Do this once:

1. Open `chrome://extensions` and click **Remove** on the old **BC assistant** card.
2. Delete the old `bc-assistant` folder, unzip the new archive and put the new `bc-assistant` folder in your home folder (steps 1–2 of "Install").
3. Click **Load unpacked** and select the new folder.
4. Enter the AssemblyAI key again (BC icon → **Settings**). The test mode and the minutes counter start from zero.
5. Reload your Google Meet tabs.

**Every later update (from 0.5.0 on):**

1. Replace the folder: delete the old `bc-assistant` in your home folder and move the new one to the same place, with the same name.
2. Open `chrome://extensions`, find **BC assistant** and click its **Reload** button (circular arrow).
3. Reload your Google Meet tabs.

Your saved calls and settings stay.

## Move the folder

Since 0.5.0 the plugin keeps its ID when the folder moves, so saved calls and settings stay. Checked on 23 Dec 2026 in a test copy of Chrome (Chrome for Testing 158, Mac): the plugin saved a call; Chrome was closed; the folder was moved to another place; Chrome was started again and the plugin was loaded from the new place. The ID, the saved call and the settings were the same.

1. Close Chrome. Move the `bc-assistant` folder to the new place.
2. Start Chrome, open `chrome://extensions`, click **Load unpacked** and select the folder in its new place.
3. Open the BC icon → **Saved calls**: your calls are there.

**Don't click Remove on the old card:** Remove deletes the saved calls. Not checked yet in a regular Chrome: what the old card shows after the move, and whether Chrome remembers the new place after the next restart. If something looks different (an error on the card, two BC assistant cards, no calls), don't remove anything and send the developer a screenshot.

## Remove

Open `chrome://extensions`, click **Remove** on the **BC assistant** card, then delete the `bc-assistant` folder from your home folder.

**Removing the plugin deletes your saved calls.** Download the ones you need first (BC icon → **Saved calls** → **Download**). Clearing Chrome's data for all sites may delete them too.

## Something wrong?

- The menu says "Reload the Meet tab": reload the Google Meet tab and try again.
- The BC icon is not in the toolbar: do step 7 again.
- Anything else: send the developer a screenshot.
