# ZerOS for Windows

## Trusted local session

Extract the entire release. Double-click `Start-ZerOS.bat` or use PowerShell:

```powershell
.\Start-ZerOS.ps1 -TrustedLocal
```

This uses the release's `ZerOS-PRO\Hardware\Nas\Root` volume and `Toolchain\Dist` assets. It requires a local Chromium browser (Chrome or Edge); if lookup fails, set `ZEROS_CHROME` to the path of the local browser executable. The launcher starts a fresh browser with a disposable profile and its own loopback page and NAS servers. The private NAS grant is handed to that browser through inherited pipes. Copying a URL into another browser or tab does not authorize it.

Close the trusted browser to end the session; leave the launcher window open until shutdown completes. Do not serve the same volume from another terminal or process. The launcher reserves loopback port 8765 without listening while the session is open to exclude another launcher or the fixed-port NAS command. If the port is unavailable, it exits without connecting to, stopping, or restarting the service already there. This guard cannot coordinate separately embedded NAS instances using other ports; those must use another volume. The virtual NIC service is started separately. Commands run in the guest terminal.

## Public preview and offline check

```powershell
.\Start-ZerOS.ps1 -PublicPreview
.\Start-ZerOS.ps1 -TrustedLocal -CheckOnly
```

Public preview only serves the local page at `http://127.0.0.1:5173/` once Vite confirms it is listening. **Private NAS storage is unavailable**, and preview does not start a NAS, so the guest can stop at storage-dependent boot. A busy page port is an error rather than a service to reuse. `-CheckOnly` verifies the release and imports the packaged launcher dependencies without starting a browser, opening a listening port, or starting a NAS. Run it against a clean extracted release.

## Packaging

Pass an isolated, freshly built volume to `pack.ps1 -GuestRoot <volume>`. The package carries the trusted entry, its modules, the production `Dist`, and these instructions. For staging with an existing VSIX, use `-VsixFile`; without it, `vsce.cmd` must be available on PATH. The published directory and ZIP are checked before replacing the release. The local browser itself is not bundled.

For `node Toolchain/release-build.mjs --work <directory>`, use a writable ASCII path for the Windows compiler. If the path passes through a junction, the real target path must also be ASCII, including when the last directory is yet to be created. The release driver uses the resolved path for the workspaces. Node CLI entry points also work through junctions without `--preserve-symlinks-main`.

Direct `node ZerOS-PRO/Hardware/Nas/Server/serve.mjs` is a different entry: it listens on port 8765 and uses the absolute `ZEROS_GUEST_ROOT` when set, otherwise the checkout's `ZerOS-PRO\Hardware\Nas\Root`. It does not create a trusted browser session. For an explicitly selected volume and trusted production assets, use `node Toolchain/nas-kiosk.mjs <volume> [trusted-dist]` only if that volume has no other NAS owner. The Windows launcher always passes the bundled volume explicitly.
