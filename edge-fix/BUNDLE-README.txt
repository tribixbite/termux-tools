Edge Canary (non-debuggable) + CFC extension — offline install bundle
=====================================================================

Variant: see VARIANT.txt
  patched  edge-fix build: telemetry/tracker code stubbed, re-signed with the
           edge-fix key. Updates an Edge from an earlier patched bundle in
           place. USB security keys / Google passkeys do NOT work.
  stock    Microsoft's original signed APKs with the same flags and extension.
           Passkeys and USB security keys work. Updates a Play Store Edge
           Canary in place; replacing a patched Edge needs --wipe.
  Both use the same flags (telemetry hosts DNS-blocked) and measured the same
  memory (5 tabs, tablet: patched 890/867 MB, stock 849/916 MB).

Contents
  install.sh            installer (bash + adb; no internet needed)
  apks/                 Edge Canary split APKs (see Variant)
  cfc-ext/              CFC (Claude-in-Chrome) extension, unpacked, with its
                        manifest key (id defkpflanhkgnhdhdehfbmkhphboncdg)
  chrome-command-line   Chromium flags: memory limits, telemetry DNS blocking,
                        --load-extension=/data/local/tmp/cfc-ext
  cfc-ext.crx           the same extension, signed (same id), for GrapheneOS
  bridge/dist/cli.js    CFC bridge (claude-chrome-android), runs under node

Requirements
  - arm64 phone, Android 11 or newer.
  - adb access to the phone (any of the three ways below). Wi-Fi without
    internet is enough for wireless debugging.
  - USB debugging must STAY ON afterwards. This build is not debuggable
    (about 20% less memory), so Edge reads the flags file, and with it the
    extension, only while USB debugging is on and debug_app names Edge.
    install.sh turns both on.

Install
  1. Developer options: on the phone, Settings > About phone, tap
     "Build number" 7 times. Then Settings > Developer options > USB debugging on.
  2. Run the installer with ONE of:
     a) A computer with adb, phone on USB:
          bash install.sh
     b) Another phone/tablet with Termux and adb (pkg install android-tools),
        same Wi-Fi: on the target, Developer options > Wireless debugging >
        "Pair device with pairing code", then on the other device:
          adb pair <ip>:<pair-port> <code>
          adb connect <ip>:<port shown under Wireless debugging>
          bash install.sh <ip>:<port>
     c) The phone itself, if Termux and android-tools are already installed:
        split-screen Termux and Settings > Wireless debugging, then
          adb pair 127.0.0.1:<pair-port> <code>
          adb connect 127.0.0.1:<port>
          bash install.sh 127.0.0.1:<port>
  3. install.sh ends with "CFC extension ... is loaded" when everything works.
     On a fresh install Edge first shows its setup screens (default browser,
     sign-in, privacy); the extension only starts after them. Finish them on
     the phone and run install.sh again; the second run keeps everything.

If Edge is already installed
  - Same signature (patched over patched, stock over Play Store Edge Canary):
    updated in place; tabs, logins and settings are kept.
  - Different signature: Android refuses the update. "bash install.sh --wipe"
    uninstalls it first, which DELETES that Edge's data. Sync your Microsoft
    account first if you need it.
  - An installed Edge newer than this bundle can't be downgraded in place.

Using the CFC tools on that phone
  The extension talks to the bridge on the same phone (localhost:18963).
  In Termux with node installed:  node bridge/dist/cli.js
  (installing node itself needs internet once: pkg install nodejs)

Known limits
  - patched variant: USB security keys and Google Password Manager passkeys
    fail (NotAllowedError). Google Play services serves WebAuthn only to
    browsers signed with a certificate on Google's allowlist; this build is
    re-signed. Use the stock variant if you need them.
  - GrapheneOS: Edge never reads the flags file there, so the flags (memory
    limits, telemetry DNS blocking) do not apply and the unpacked extension
    does not load. Install the extension from cfc-ext.crx instead (tested on
    a Pixel 8 Pro, Edge 162):
      1. Copy cfc-ext.crx to the phone's Download folder.
      2. Edge > menu > Settings > About Microsoft Edge: tap the version line
         7 times. Back to Settings > Developer options.
      3. "Extension install by crx" > Choose .crx file > pick it > OK > Add.
    A CRX-installed extension does not auto-update; repeat with a newer CRX.
    Stock Android (Samsung, Pixel stock, Saga) loads everything from install.sh.
  - Turning USB debugging off later disables the flags and the extension
    until it is turned back on and Edge is restarted.
