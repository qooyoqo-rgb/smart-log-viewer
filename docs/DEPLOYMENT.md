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
