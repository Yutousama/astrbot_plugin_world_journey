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

## 本项目

- AstrBot 套壳、插件与脚本由 **yutou** 维护，MIT。
- 如果上游后续提供独立 LICENSE 文件，以 `raw/LICENSE` 为准并替换本节说明。
