## [0.5.5](https://github.com/tinoy1336/pi-extensions/compare/focus-gate-v0.5.4...focus-gate-v0.5.5) (2026-12-26)

### Bug Fixes

* **focus-gate:** gate v2 tinshell launcher and screengrab actions ([031c88c](https://github.com/tinoy1336/pi-extensions/commit/031c88ca046b4e666e887c3305f50e60a8130b2d))

## [0.5.4](https://github.com/tinoy1336/pi-extensions/compare/focus-gate-v0.5.3...focus-gate-v0.5.4) (2026-10-18)

### Bug Fixes

* **focus-gate:** read an app name, not a redirect, after run.sh ([f0a8952](https://github.com/tinoy1336/pi-extensions/commit/f0a8952e8a4ddac79b24b53526ab47b9805fe555))

## [0.5.3](https://github.com/tinoy1336/pi-extensions/compare/focus-gate-v0.5.2...focus-gate-v0.5.3) (2026-10-13)

### Bug Fixes

* **focus-gate:** tell a session's own model when /focus moves the mode ([1a64261](https://github.com/tinoy1336/pi-extensions/commit/1a642616eb0e81379fb6800eaff07d2a7a3c71db))

## [0.5.2](https://github.com/tinoy1336/pi-extensions/compare/focus-gate-v0.5.1...focus-gate-v0.5.2) (2026-10-13)

### Bug Fixes

* **focus-gate:** stop saying the operator is away when focus mode is on ([13242ad](https://github.com/tinoy1336/pi-extensions/commit/13242addcff0328609273d6d56d73203d2ceb8f3))

## [0.5.1](https://github.com/tinoy1336/pi-extensions/compare/focus-gate-v0.5.0...focus-gate-v0.5.1) (2026-10-09)

### Bug Fixes

* **focus-gate:** stop notifying the toggling session of its own flip ([d0b211f](https://github.com/tinoy1336/pi-extensions/commit/d0b211f30772fc055c9bc7d41cf220a829787344))

## [0.5.0](https://github.com/tinoy1336/pi-extensions/compare/focus-gate-v0.4.0...focus-gate-v0.5.0) (2026-10-04)

### Features

* **focus-gate:** steer the toggle notice and forward the /focus tail ([b050ac5](https://github.com/tinoy1336/pi-extensions/commit/b050ac5ed189f60b3e5b164c95d4728464fcba7b))

## [0.4.0](https://github.com/tinoy1336/pi-extensions/compare/focus-gate-v0.3.0...focus-gate-v0.4.0) (2026-09-26)

### Features

* **fleet:** require a caller-supplied name at hire ([3995674](https://github.com/tinoy1336/pi-extensions/commit/3995674425b0245907a2ecd963e6e61c320c117d))

## [0.3.0](https://github.com/tinoy1336/pi-extensions/compare/focus-gate-v0.2.0...focus-gate-v0.3.0) (2026-09-26)

### Features

* **canon:** name each category's id in the rendered heading ([ae77cc5](https://github.com/tinoy1336/pi-extensions/commit/ae77cc5018f7e22c7058797b7501350623eb1721))
* **ext-lib:** add the session transport module ([6452db3](https://github.com/tinoy1336/pi-extensions/commit/6452db3b79f5b446e4c389fec3cb7d75db199b3f))
* **ipc:** add the ipc session transport and retire the broadcast tool ([cbeeaa0](https://github.com/tinoy1336/pi-extensions/commit/cbeeaa0b149c50215b082a5ad2301aca17d72f20))

### Bug Fixes

* **build:** reach the crew store through the io-guard package ([12ee61c](https://github.com/tinoy1336/pi-extensions/commit/12ee61c58b384a04ea5f50111332b9df1cb6371c))
* **deepseek-cost:** show two units in the window countdown ([eb8b6ef](https://github.com/tinoy1336/pi-extensions/commit/eb8b6efd452190c2d03749bdd9e110f3926162e1))
* **fleet:** admit loader tools at activation ([f69ff8c](https://github.com/tinoy1336/pi-extensions/commit/f69ff8c544e4491c7b577b3b5881bd14792866e8))
* **fleet:** correct the loader exception's rationale ([6f42f3b](https://github.com/tinoy1336/pi-extensions/commit/6f42f3b2b6cb9ab3940833f7862ede7ec3619a87))
* **fleet:** exempt loader tools by name, not by suffix ([97080cf](https://github.com/tinoy1336/pi-extensions/commit/97080cf80282cdf270315ddc836bfe3e6db074c5))
* **fleet:** keep loader tools selected so a wake cannot rewrite the prompt ([ae18529](https://github.com/tinoy1336/pi-extensions/commit/ae18529ad5ebf3fda6a50e0ff150651ae6822f56))
* **fleet:** require a landing bullet, or no text at all ([04b1209](https://github.com/tinoy1336/pi-extensions/commit/04b120915734eba58e756fa4a39a7ed671b8a197))
* **release:** scope the package's release analysis to its own commits ([b6f4fcc](https://github.com/tinoy1336/pi-extensions/commit/b6f4fcc567b9a3e5f118c3c5252e05b8f70cd916))

## [0.2.0](https://github.com/tinoy1336/pi-extensions/compare/focus-gate-v0.1.0...focus-gate-v0.2.0) (2026-09-24)

### Features

* **packages:** name every extension entry index.ts, split io-guard out of fleet ([9d83979](https://github.com/tinoy1336/pi-extensions/commit/9d83979a6a0e0f8db3f6e1cc0481390bb7b959a0))
* **release:** publish a package's first version from a dispatch-only workflow ([372314a](https://github.com/tinoy1336/pi-extensions/commit/372314a942d8c0f574215db9832b82bb6cfd7b45))

### Bug Fixes

* **docker:** count the full set's loaded entries from the manifests ([a78416c](https://github.com/tinoy1336/pi-extensions/commit/a78416c19f465209ad5ceb81c3486e093fcddc99))
* **docker:** expect one extension per fleet package in the matrix ([ba17618](https://github.com/tinoy1336/pi-extensions/commit/ba1761894545760e2c99cd5230c0c85e23bbefdb))
* **release:** publish with the NPM_TOKEN secret instead of OIDC ([202045f](https://github.com/tinoy1336/pi-extensions/commit/202045fef3cfc979b988509d6ec8d9b45da5cf26))
