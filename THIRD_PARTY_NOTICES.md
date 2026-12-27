# 第三方声明

## coopani-world-journey（上游引擎）

- 原项目：<https://www.npmjs.com/package/coopani-world-journey>
- 作者：Mr.Q
- 许可：MIT（见 `raw/package.json` 的 `license` 字段）
- 说明：`raw/` 为只读上游源码。本项目的 AstrBot 接入层只做宿主适配与插件封装，
  不修改上游逻辑；发布包把上游源码放在 `raw/`，由 sidecar 在运行时动态加载。
  感谢原项目提供的旅行引擎。

## tsx / esbuild（sidecar TypeScript 转换器）

- [tsx](https://github.com/privatenumber/tsx) 与 [esbuild](https://github.com/evanw/esbuild) 均采用 MIT 许可。
- 许可全文随包放在 `engine/node_modules/tsx/LICENSE` 和 `engine/node_modules/esbuild/LICENSE.md`。后者也涵盖 `engine/tsx-bin/` 下的 esbuild 平台二进制。

## amaro（保留的旧版转换器产物）

- 项目：<https://github.com/nodejs/amaro>
- 许可：MIT（`engine/amaro/LICENSE-amaro.md`）
- 说明：旧版构建曾用 amaro 转换上游 TypeScript。本次保留原产物，sidecar 统一使用 tsx/esbuild。amaro 内核为 SWC 编译成的 WebAssembly。
- amaro 的 `dist/` 里同时打包了 SWC 的 WebAssembly 产物，遵循 Apache-2.0
  （见 `engine/amaro/LICENSE`，Copyright 2024 SWC contributors）。

## 足迹页的浏览器依赖与本地地球边界

- [MapLibre GL JS 5.x](https://github.com/maplibre/maplibre-gl-js)（BSD-3-Clause）：随包放在
  `pages/config-center/vendor/maplibre/`，许可全文为同目录的 `LICENSE.txt`；只在已配置瓦片地图时按需加载。
- [d3-geo](https://github.com/d3/d3-geo)（ISC）与 [topojson-client](https://github.com/topojson/topojson-client)
  （BSD-3-Clause）：压缩合并在 `pages/config-center/vendor/world-journey-geo.js`，用于本地 Canvas 地球的正交投影、
  大圆和 TopoJSON 解码。两者的源码与许可来自对应 npm 开发依赖。
- 低清地球边界 `pages/config-center/vendor/world-110m.topo.json` 来自兼容地图服务的标准国家边界数据：
  Natural Earth 1:10m Cultural Vectors（公共领域），按中国标准国界合并整理，并按球面三角面积保留轮廓折点后随包保存。边界仅用于本地地球点亮，不替代标准地图；
  样式中的正式国界和行政区仍由用户配置的地图服务提供。重新生成与离线刷新脚本、固定版本和校验值见
  `scripts/build-footprint-assets.mjs`、`pages/config-center/vendor/assets.json`。
- 本地地球的一级行政区边界 `pages/config-center/vendor/world-admin1.topo.json` 由本项目在开发期从自建兼容地图服务的
  `boundaries/admin1.geojson` 资料中，筛选 `geo/city_geo.json` 可到访城市涉及的 45 个国家的一级行政区，统一绕向、
  保护主要轮廓后简化并量化生成（1761 个面片、约 0.95MB）。该资产仅用于本地地球的省 / 州边界显示和到访省 / 州高亮，
  不替代标准地图；运行时本地地球不读取地图服务，离线也可显示。源数据的原始来源与分发许可由地图服务的资料提供方决定。

## 本项目

- AstrBot 套壳、插件与脚本由 **yutou** 维护，MIT。
- 如果上游后续提供独立 LICENSE 文件，以 `raw/LICENSE` 为准并替换本节说明。
