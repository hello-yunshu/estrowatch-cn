# 第三方组件

## NumberFlow 0.5.12

- 用途：首页与专业视图的许愿计数数字滚动（自动快照更新约 450 ms）。
- 源码：https://github.com/barvian/number-flow（npm `number-flow`）
- 许可证：MIT，Copyright (c) 2024 Maxwell Barvian，全文见 `assets/vendor/number-flow.LICENSE.md`
- 托管方式：本地打包为 IIFE，随站点发布为 `/number-flow.js`；运行时不访问任何 CDN，不发送网络请求，不含遥测。
- 打包命令：

  ```sh
  npm i number-flow@0.5.12 esbuild
  ./node_modules/.bin/esbuild node_modules/number-flow/dist/index.mjs \
    --bundle --format=iife --global-name=NumberFlow --minify --target=es2019 \
    --outfile=assets/vendor/number-flow.js
  ```

- 定制：页面只设置 `value`、`format`、`numberSuffix`、`locales`、动画时长与 `animated`；不修改库代码。库自身遵循 `prefers-reduced-motion`。

## 其他

- 站点无前端框架、无分析 SDK、无字体或图标 CDN；所有图标为内联 SVG，字体使用系统字体栈。
- Python 依赖见 `requirements.txt`（requests、beautifulsoup4 等），只在构建与监测脚本中使用，不进入网页。
