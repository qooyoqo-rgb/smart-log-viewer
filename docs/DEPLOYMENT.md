# GitHub Pages 部署

公开网址：<https://qooyoqo-rgb.github.io/smart-log-viewer/>

仓库：<https://github.com/qooyoqo-rgb/smart-log-viewer>

## 自动发布

仓库的 **Settings → Pages → Build and deployment → Source** 使用 **GitHub Actions**。

推送到 `main` 后，`.github/workflows/deploy-pages.yml` 会安装锁定版本的依赖、运行测试、构建，并将 `dist/` 发布到 GitHub Pages。也可以在 **Actions → Deploy GitHub Pages → Run workflow** 手动发布。

```bash
git push origin HEAD:main
```

在 Actions 中确认 `build` 和 `deploy` 均成功后，打开公开网址。浏览器若保留旧版本，请刷新页面。

## 本地验证

```bash
npm ci
npm test -- --maxWorkers=2
npm run build
npm run preview
```

构建使用相对资源路径，支持 GitHub Pages 的 `/smart-log-viewer/` 子路径。Worker、SQLite WASM 和合成示例数据随构建发布，不需要后端服务。

## 数据处理

访客选择的传感器日志、地图和车辆配置只在其浏览器内读取与处理。网站不包含上传接口。`public/demo/` 是可公开的合成示例；真实日志和本地验证输出不应加入仓库或构建目录。

## 更新后的浏览器缓存

主页面和数据 Worker 均使用带内容哈希的脚本文件名，避免浏览器把新页面与旧后台模块混用。Worker 启动时校验数据协议版本；版本不一致会显示强制刷新提示，阻止旧结构进入界面。修改 Worker 返回的数据结构时同步更新 `src/lib/worker-protocol.ts`。

GitHub Pages 的 HTML 缓存可能短暂保留旧页面。发布后已打开的网页可用 `Ctrl+Shift+R` 强制刷新，再重新选择本地数据；不需要重新生成传感器日志。
