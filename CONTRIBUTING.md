# Contributing

There are two primary areas to help expand support:

1. Adding support for more models of scales. You need to be comfortable with modding firmware, or trust AI to do it for you, and be willing to then install that on your own device. We will only accept PRs where you confirm you have tested the firmware on the model you are support.
2. Adding more `<model, firmware>` pairs. A bluetooth connection can read the model, and confirm what firmware Withings is advertising for it.

However, bug fixes, functionality refinements, and other ideas are all welcome!

For anything beyond small fixes, please start a discussion under [Ideas](https://github.com/yourownweigh/YourOwnWeigh/discussions/categories/ideas) first, so we can agree on the direction before you build it. YOW is maintained in spare time, so reviews can take a few days.

If your change affects setup, behaviour or what users see, update the docs that describe it in the same PR (README files, `docs/`, `contracts/`).

## Known Firmware Versions

These models are mapped:

| Scale | Stock Firmware | URL |
| --- | --- | --- |
| Body (**WBS13**) | v1311 | https://wbs13-fw.withings.net/wbs13/wbs13_1311_lb2w93.bin |
| Body (**WBS06**) | v1181 | http://cdnfw.withings.net/wbs06/wbs06_1181_XFUxfc.bin |
| Body+ (**WBS05**) | v1651 | http://cdnfw.withings.net/wbs05/wbs05_1651_LJ24pf.bin |
| Body+ (**WBS05S**) | v171 | http://cdnfw.withings.net/wbs05s/wbs05s_171_jm1oTs.bin |
| Body Cardio (**WBS04**) | v2231 | http://cdnfw.withings.net/wbs04/wbs04_2231_1xHtQN.bin |
| Wireless Scale (**WS-30 / WBS03**) | v921 | http://cdnfw.withings.net/wbs03/wbs03_921_dR7wKb.bin |
| Smart Body Analyzer (**WS-50 / WBS02**) | v1721 | http://cdnfw.withings.net/wbs02/wbs02_1721_qrH14m.bin |

### Identifying New Firmwares

In the web app, if you do a scan and connect to unrecognised scales, you should receive details you can kindly share in a Github issue / PR. What you are sharing includes nothing secret or personal to you - it is details about what firmware is intended to go with what model of scales.

## Adding Model Support

If you have unsupported scales, see above for how to identify the firmware over Bluetooth, which should give you a URL you can use to download the latest firmware for your scales.

Once you have those, you need to patch that firmware to:

- Identify the stock image and layout: model, firmware and bootloader versions, source URL/hash, image sections and checksums.
- Replace the boot 'Hello' image with the smiley face image.
- Redirect syncing: make the server hostname configurable and persistent, identify every relevant connection path, and establish supported protocols and hostname limits.
- Support Bluetooth setup and OTA: identification, configuration, transfer acknowledgements and completing setup. Reuse existing Wi-Fi commands where possible; these do not necessarily require a firmware patch.
- Support the server protocol: verify authentication, user/settings responses, measurement parsing and timestamps against the new model.
- Package the patch: add the maintainer builder, portable bridge recipe, model validation and expected output hashes. Confirm compiler-built and recipe-generated images match.
- Test on hardware: update, reboot, confirm version, retain configuration, and deliver a real reading with the correct user, value and timestamp.

When submitting a PR _please confirm your model as read physically from the device, and that you've tested the firmware end to end on that device_.

## Translations

All UI text lives in `server/ts/i18n.ts`. English (`en`) is the source catalog and the fallback.

- Every other catalog is typed `Record<MessageKey, string>`, so `npm run server:typecheck` fails when a key is missing.
- Keep placeholders such as `{model}` as they are.
- The firmware page script (`server/static/firmware.js`) and the bridge write English. The server hands the page the `fw.` and `msg.` pairs, and the page translates text as it appears. A new bridge progress stage needs a `fw.stage…` key.
- Keep terms consistent within a catalog. The German one, for example, uses the informal "du" and "Personen" for the people on a scale.

To add a language:

1. Add its code to `LANGUAGES`.
2. Add a catalog typed `Record<MessageKey, string>` next to `de` and register it in `CATALOGS`.
3. Add its locale for dates and numbers to `LOCALES` and its own name to `LANGUAGE_NAMES`.
4. Run `npm run server:typecheck` and `npm run server:test` (`server/ts/tests/i18n.test.ts` covers the catalogs).


# AI Usage

Code produced by AI is welcome, but please have done your due diligence, and be sure you understand the shape of the changes being made.

Firmware PRs produce by AI are fine, but you have to be running this on your own scales, and have validated it works.
