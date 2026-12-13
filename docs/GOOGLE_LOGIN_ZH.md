# 配置 Google 快捷登录

Quant.AI 的仪表盘使用单一管理员身份。先用现有管理密码登录，再绑定一个 Google 账号。系统使用 Google 的账户唯一标识识别已绑定的账号，并为后续快捷登录签发与密码登录有效期相同的会话。

## 1. 创建 Google OAuth 客户端

1. 打开 [Google Cloud 控制台](https://console.cloud.google.com/)，新建一个项目或选择现有项目。
2. 打开 [Google Auth Platform](https://console.cloud.google.com/auth/overview)，开始设置。填写应用名称（例如 `Quant.AI`）、用户支持邮箱和开发者联系邮箱。若仅由创建应用的 Google 账号使用，可选择 Personal 模式。使用普通 Gmail 测试时，也可以选择 **External**。如果控制台的 **Audience（受众）** 页面要求添加测试用户，将要绑定的 Google 邮箱加入 **Test users**。组织账号可按需选择 **Internal**。 [Google 受众设置](https://support.google.com/cloud/answer/15549945)
3. 打开 [Clients（客户端）](https://console.cloud.google.com/auth/clients)，选择 **Create client → Web application**。在 **Authorized redirect URIs（已获授权的重定向 URI）** 添加仪表盘访问地址加 `/api/auth/google/callback`。本项目使用服务端跳转，**Authorized JavaScript origins** 可留空。 [Google 客户端配置](https://support.google.com/cloud/answer/15549257)
4. 保存并复制 **Client ID** 和 **Client secret**。本项目请求 `openid email`，使用 Google 返回的 `sub` 识别账户。 [Google OpenID Connect](https://developers.google.com/identity/openid-connect/openid-connect)

| 环境 | 浏览器访问地址 | 授权重定向 URI |
| --- | --- | --- |
| 生产示例 | `https://quant.example.com` | `https://quant.example.com/api/auth/google/callback` |
| 本机示例 | `http://localhost:3100` | `http://localhost:3100/api/auth/google/callback` |

使用实际域名和端口。本机例子里的 `3100` 要换成实际 `PORT`。浏览器访问的协议、主机、端口须与回调地址一致，回调末尾不要加 `/`。通过反向代理访问时，使用浏览器能访问的外部 HTTPS 地址。方案以外部域名根路径部署为前提。 [Google 回调匹配规则](https://developers.google.com/identity/openid-connect/openid-connect#redirect-uri)

## 2. 配置 Quant.AI

在服务端 `.env` 或部署环境中填写以下三项，然后重启应用。`CLOSE_POSITION_PASSWORD` 用于密码登录和签发管理员会话。登录后可直接编辑配置，敏感操作仍需按页面提示确认。

```dotenv
GOOGLE_OAUTH_CLIENT_ID=你的客户端ID.apps.googleusercontent.com
GOOGLE_OAUTH_CLIENT_SECRET=你的客户端密钥
GOOGLE_OAUTH_REDIRECT_URI=https://quant.example.com/api/auth/google/callback
```

把 Client secret 保存在服务端的环境变量或密钥管理中。未配置 Google 时，登录框提供密码登录。要关闭 Google 快捷登录，可以移除任一 Google 配置并重启应用，已签发的仪表盘会话会在原有效期结束时过期。

## 3. 绑定并验证

1. 从上面配置的仪表盘地址打开页面，输入管理密码登录。
2. 点击页头的 **绑定 Google**，在 Google 页面选择要绑定的账号并完成授权。
3. 回到仪表盘后，绑定成功提示会在约 4 秒后消失。页头的 **Google 已绑定** 持续显示当前绑定状态。
4. 退出，再点击 **使用 Google 登录**，选择刚绑定的同一个账号。成功登录时出现一次短提示，刷新页面不会重复显示。选到其他账号时，登录框保留错误提示，可重试或使用管理密码。

绑定保存在仪表盘使用的数据库里。迁移服务时保留该数据库即可保留绑定。

### 页面验收

- 未绑定时，使用管理密码登录后，页头显示 **绑定 Google**。绑定成功后，页头改为 **Google 已绑定**，且隐藏绑定按钮。
- Google 登录成功、完成绑定和注销都使用约 4 秒自动消失的 Toast。手机上的仪表盘 Toast 显示在底部安全区。会话或授权失效时，登录框保留重试提示。
- `node tests/system/authToastBrowser.test.mjs` 使用模拟授权，覆盖 390 px 和 1440 px 视口、绑定前后控件互斥、登录回调不重复提示、注销后的登录框和减少动态效果的系统设置。

## 常见问题

- **`redirect_uri_mismatch`**。核对 Google Cloud 中的重定向 URI 和 `GOOGLE_OAUTH_REDIRECT_URI`。协议、域名、端口和路径都需要完全一致。 [Google 回调匹配规则](https://developers.google.com/identity/openid-connect/openid-connect#redirect-uri)
- **Google 拒绝访问**。检查 Google Auth Platform 中的受众类型、测试账号及 Workspace 管理策略。对外发布时，在 **Audience** 和 **Verification Center** 查看项目的发布和品牌验证要求。 [Google 受众设置](https://support.google.com/cloud/answer/15549945) · [Google 品牌验证](https://developers.google.com/identity/verification/authentication-policy-compliance)
- **授权后提示验证失败**。确认服务器能访问 `https://oauth2.googleapis.com`，核对 Client ID、Client secret 和回调地址来自同一个 OAuth 客户端，然后从仪表盘重新发起授权。
