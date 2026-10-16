# R2 — DeepSeek 独立意见

日期：2026-10-09。官方 endpoint：`https://api.deepseek.com/chat/completions`；requested：`deepseek-chat`；returned：`deepseek-flash`。

输入见 [R2 packet](r2-input.md)，SHA-256 `2279c4b30c7bd27664c2e3ef4ac7dc7a8b60b5520072bffb92220628b570304a`。以下正文保留原意见；Codex 采纳范围与分歧见[裁决](README.md#codex-裁决)。评审只讨论输入，没有运行构建、实验或测试。

原始正文：2982 bytes，SHA-256 `7f244958a220a11c84f4cd845e45c56679fbf2ce00f94a19b5b616c12d78f890`。

## 完整意见

````````text
1) VERDICT: ACCEPT_NEXT_STEP

2) 前三个问题
- 顺序是否合理：证实。M1→M2→M3 与 plan:51 的 E1 出口（native sampling 要么有界证据、要么显式 environment-blocked）及 gate:940-964 的 E1 判定一致；XPC 归属未证前不启动 20 轮，符合 native-run:641-648 的 fail-closed 与 gate:269 的 scope 要求。属推断：M1 内 A/B 并行不冲突，因 A 只产出有界 smoke，B 只产出机制可用性结论，二者都不冒充 reference pass。
- XPC 归属：待验证。当前 runner 仅 PPID 后代（native-run:698-700），gate 要求 tauri-app-plus-webkit-xpc（gate:269），native.mjs:81-92 只校验 schema/status/scope，不证明归属机制存在。材料未给出任何普通权限下可用的归属 API，故不得断言某私有 API/进程名/PPID 可靠。
- 20 轮与 p95：证实。REQUIRED_NATIVE_COLD_START_RUNS=20 是既有常量（gate:17、native-run:20、gate:249/345），非本轮新阈值；percentile 线性插值已存在（contract:103-115）。待验证：cold-start/UI/process 三类分母是否被 gate 分别校验，材料只显示 sampleCount 与 processEvidence.runs 各自 ≥20，未显示 UI 分母独立校验。

3) 推荐执行顺序表
| 工作 | 依赖 | 证据出口 |
|---|---|---|
| M1-A 解锁重建 unsigned Release，有界 short smoke，确认 debounce50 | 桌面解锁 | 成功/失败/blocked raw + 退出结果；非正式 p95 |
| M1-B 普通权限 XPC 归属可行性 | 无（与 A 并行） | 可用/不可用/未知 + 原始失败材料 |
| M2 冻结 source/build/fixture/参考机/窗口/分母/算法/清理 | M1 可用且 smoke 链路有效 | 冻结清单 + 受影响回归对当前 source 绑定 |
| M3 正式 20 cold-start native batch | M2 且 XPC 机制成功 | 全部 §15.7 预算 PASS 才关 E1 |
| 并行准备 disk-full/WebView fault、8h 长跑标准、Windows 输入 | 无 | 工具与标准，不冒充 E2 PASS |

4) XPC 可行性分支与缺失输入
- 候选一：OS 公开归属/责任关系接口（如可查询进程归属的公开 API）。成功出口：能证明归属关系，且并行另一独立 WebView/app 不被误纳入，含进程身份、生命周期与退出证据。失败出口：查不到公开普通权限可靠机制，或分类不完整 → 明确 blocked 并保留原始失败材料。
- 候选二：App 可用公开接口 + runner 独立核验（非自报）。成功/失败出口同上；schema 通过、同名、同时出现、nonce 自报、hash 一致性均不足。
- 缺失输入：具体 API 名称与可用性、macOS 版本、是否需额外 entitlement、一对多/共享系统服务分类规则、无法分类进程的处理方式。普通权限不可证明时：保持 blocked，不自行授权提权/私有 API/VM，不改预算，不用全局 RSS 或相减估算冒充 App 资源。

5) 对用户最关键的一句话：M1 可立即开始，但 XPC 归属机制未证可用前，正式 20 轮不得启动，E1 保持未关闭。
````````

## 原始回执

````````json
{
  "status": "COMPLETE",
  "requested_model": "deepseek-chat",
  "returned_model": "deepseek-flash",
  "response_id": "00a1014c-c684-4bf0-955e-0e7441768b42",
  "finish_reason": "stop",
  "usage": {
    "prompt_tokens": 8890,
    "completion_tokens": 819,
    "total_tokens": 9709,
    "prompt_tokens_details": {
      "cached_tokens": 5504
    },
    "prompt_cache_hit_tokens": 5504,
    "prompt_cache_miss_tokens": 3386
  },
  "packet_sha256": "2279c4b30c7bd27664c2e3ef4ac7dc7a8b60b5520072bffb92220628b570304a",
  "response_bytes": 3469,
  "response_sha256": "05fb4dd1c5ec099a7e706c75a561455a4d36f5cf5973314c459128f11e1f6497",
  "elapsed_seconds": 4.83
}
````````

## 原始响应封存

原始 `deepseek-response.json`：3469 bytes，SHA-256 `05fb4dd1c5ec099a7e706c75a561455a4d36f5cf5973314c459128f11e1f6497`；以下 base64 可解码恢复原始响应字节。只封存响应，不包含请求脚本或凭据。

````````base64
eyJpZCI6IjAwYTEwMTRjLWM2ODQtNGJmMC05NTVlLTBlNzQ0MTc2OGI0MiIsIm9iamVjdCI6ImNo
YXQuY29tcGxldGlvbiIsImNyZWF0ZWQiOjE3OTE1MzE5NjMsIm1vZGVsIjoiZGVlcHNlZWstZmxh
c2giLCJjaG9pY2VzIjpbeyJpbmRleCI6MCwibWVzc2FnZSI6eyJyb2xlIjoiYXNzaXN0YW50Iiwi
Y29udGVudCI6IjEpIFZFUkRJQ1Q6IEFDQ0VQVF9ORVhUX1NURVBcblxuMikg5YmN5LiJ5Liq6Zeu
6aKYXG4tIOmhuuW6j+aYr+WQpuWQiOeQhu+8muivgeWunuOAgk0x4oaSTTLihpJNMyDkuI4gcGxh
bjo1MSDnmoQgRTEg5Ye65Y+j77yIbmF0aXZlIHNhbXBsaW5nIOimgeS5iOacieeVjOivgeaNruOA
geimgeS5iOaYvuW8jyBlbnZpcm9ubWVudC1ibG9ja2Vk77yJ5Y+KIGdhdGU6OTQwLTk2NCDnmoQg
RTEg5Yik5a6a5LiA6Ie077ybWFBDIOW9kuWxnuacquivgeWJjeS4jeWQr+WKqCAyMCDova7vvIzn
rKblkIggbmF0aXZlLXJ1bjo2NDEtNjQ4IOeahCBmYWlsLWNsb3NlZCDkuI4gZ2F0ZToyNjkg55qE
IHNjb3BlIOimgeaxguOAguWxnuaOqOaWre+8mk0xIOWGhSBBL0Ig5bm26KGM5LiN5Yay56qB77yM
5ZugIEEg5Y+q5Lqn5Ye65pyJ55WMIHNtb2tl77yMQiDlj6rkuqflh7rmnLrliLblj6/nlKjmgKfn
u5PorrrvvIzkuozogIXpg73kuI3lhpLlhYUgcmVmZXJlbmNlIHBhc3PjgIJcbi0gWFBDIOW9kuWx
nu+8muW+hemqjOivgeOAguW9k+WJjSBydW5uZXIg5LuFIFBQSUQg5ZCO5Luj77yIbmF0aXZlLXJ1
bjo2OTgtNzAw77yJ77yMZ2F0ZSDopoHmsYIgdGF1cmktYXBwLXBsdXMtd2Via2l0LXhwY++8iGdh
dGU6MjY577yJ77yMbmF0aXZlLm1qczo4MS05MiDlj6rmoKHpqowgc2NoZW1hL3N0YXR1cy9zY29w
Ze+8jOS4jeivgeaYjuW9kuWxnuacuuWItuWtmOWcqOOAguadkOaWmeacque7meWHuuS7u+S9leaZ
rumAmuadg+mZkOS4i+WPr+eUqOeahOW9kuWxniBBUEnvvIzmlYXkuI3lvpfmlq3oqIDmn5Dnp4Hm
nIkgQVBJL+i/m+eoi+WQjS9QUElEIOWPr+mdoOOAglxuLSAyMCDova7kuI4gcDk177ya6K+B5a6e
44CCUkVRVUlSRURfTkFUSVZFX0NPTERfU1RBUlRfUlVOUz0yMCDmmK/ml6LmnInluLjph4/vvIhn
YXRlOjE344CBbmF0aXZlLXJ1bjoyMOOAgWdhdGU6MjQ5LzM0Ne+8ie+8jOmdnuacrOi9ruaWsOmY
iOWAvO+8m3BlcmNlbnRpbGUg57q/5oCn5o+S5YC85bey5a2Y5Zyo77yIY29udHJhY3Q6MTAzLTEx
Ne+8ieOAguW+hemqjOivge+8mmNvbGQtc3RhcnQvVUkvcHJvY2VzcyDkuInnsbvliIbmr43mmK/l
kKbooqsgZ2F0ZSDliIbliKvmoKHpqozvvIzmnZDmlpnlj6rmmL7npLogc2FtcGxlQ291bnQg5LiO
IHByb2Nlc3NFdmlkZW5jZS5ydW5zIOWQhOiHqiDiiaUyMO+8jOacquaYvuekuiBVSSDliIbmr43n
i6znq4vmoKHpqozjgIJcblxuMykg5o6o6I2Q5omn6KGM6aG65bqP6KGoXG58IOW3peS9nCB8IOS+
nei1liB8IOivgeaNruWHuuWPoyB8XG58LS0tfC0tLXwtLS18XG58IE0xLUEg6Kej6ZSB6YeN5bu6
IHVuc2lnbmVkIFJlbGVhc2XvvIzmnInnlYwgc2hvcnQgc21va2XvvIznoa7orqQgZGVib3VuY2U1
MCB8IOahjOmdouino+mUgSB8IOaIkOWKny/lpLHotKUvYmxvY2tlZCByYXcgKyDpgIDlh7rnu5Pm
npzvvJvpnZ7mraPlvI8gcDk1IHxcbnwgTTEtQiDmma7pgJrmnYPpmZAgWFBDIOW9kuWxnuWPr+ih
jOaApyB8IOaXoO+8iOS4jiBBIOW5tuihjO+8iSB8IOWPr+eUqC/kuI3lj6/nlKgv5pyq55+lICsg
5Y6f5aeL5aSx6LSl5p2Q5paZIHxcbnwgTTIg5Ya757uTIHNvdXJjZS9idWlsZC9maXh0dXJlL+WP
guiAg+acui/nqpflj6Mv5YiG5q+NL+eul+azlS/muIXnkIYgfCBNMSDlj6/nlKjkuJQgc21va2Ug
6ZO+6Lev5pyJ5pWIIHwg5Ya757uT5riF5Y2VICsg5Y+X5b2x5ZON5Zue5b2S5a+55b2T5YmNIHNv
dXJjZSDnu5HlrpogfFxufCBNMyDmraPlvI8gMjAgY29sZC1zdGFydCBuYXRpdmUgYmF0Y2ggfCBN
MiDkuJQgWFBDIOacuuWItuaIkOWKnyB8IOWFqOmDqCDCpzE1Ljcg6aKE566XIFBBU1Mg5omN5YWz
IEUxIHxcbnwg5bm26KGM5YeG5aSHIGRpc2stZnVsbC9XZWJWaWV3IGZhdWx044CBOGgg6ZW/6LeR
5qCH5YeG44CBV2luZG93cyDovpPlhaUgfCDml6AgfCDlt6XlhbfkuI7moIflh4bvvIzkuI3lhpLl
hYUgRTIgUEFTUyB8XG5cbjQpIFhQQyDlj6/ooYzmgKfliIbmlK/kuI7nvLrlpLHovpPlhaVcbi0g
5YCZ6YCJ5LiA77yaT1Mg5YWs5byA5b2S5bGeL+i0o+S7u+WFs+ezu+aOpeWPo++8iOWmguWPr+af
peivoui/m+eoi+W9kuWxnueahOWFrOW8gCBBUEnvvInjgILmiJDlip/lh7rlj6PvvJrog73or4Hm
mI7lvZLlsZ7lhbPns7vvvIzkuJTlubbooYzlj6bkuIDni6znq4sgV2ViVmlldy9hcHAg5LiN6KKr
6K+v57qz5YWl77yM5ZCr6L+b56iL6Lqr5Lu944CB55Sf5ZG95ZGo5pyf5LiO6YCA5Ye66K+B5o2u
44CC5aSx6LSl5Ye65Y+j77ya5p+l5LiN5Yiw5YWs5byA5pmu6YCa5p2D6ZmQ5Y+v6Z2g5py65Yi2
77yM5oiW5YiG57G75LiN5a6M5pW0IOKGkiDmmI7noa4gYmxvY2tlZCDlubbkv53nlZnljp/lp4vl
pLHotKXmnZDmlpnjgIJcbi0g5YCZ6YCJ5LqM77yaQXBwIOWPr+eUqOWFrOW8gOaOpeWPoyArIHJ1
bm5lciDni6znq4vmoLjpqozvvIjpnZ7oh6rmiqXvvInjgILmiJDlip8v5aSx6LSl5Ye65Y+j5ZCM
5LiK77ybc2NoZW1hIOmAmui/h+OAgeWQjOWQjeOAgeWQjOaXtuWHuueOsOOAgW5vbmNlIOiHquaK
peOAgWhhc2gg5LiA6Ie05oCn5Z2H5LiN6Laz44CCXG4tIOe8uuWksei+k+WFpe+8muWFt+S9kyBB
UEkg5ZCN56ew5LiO5Y+v55So5oCn44CBbWFjT1Mg54mI5pys44CB5piv5ZCm6ZyA6aKd5aSWIGVu
dGl0bGVtZW5044CB5LiA5a+55aSaL+WFseS6q+ezu+e7n+acjeWKoeWIhuexu+inhOWImeOAgeaX
oOazleWIhuexu+i/m+eoi+eahOWkhOeQhuaWueW8j+OAguaZrumAmuadg+mZkOS4jeWPr+ivgeaY
juaXtu+8muS/neaMgSBibG9ja2Vk77yM5LiN6Ieq6KGM5o6I5p2D5o+Q5p2DL+engeaciSBBUEkv
Vk3vvIzkuI3mlLnpooTnrpfvvIzkuI3nlKjlhajlsYAgUlNTIOaIluebuOWHj+S8sOeul+WGkuWF
hSBBcHAg6LWE5rqQ44CCXG5cbjUpIOWvueeUqOaIt+acgOWFs+mUrueahOS4gOWPpeivne+8mk0x
IOWPr+eri+WNs+W8gOWni++8jOS9hiBYUEMg5b2S5bGe5py65Yi25pyq6K+B5Y+v55So5YmN77yM
5q2j5byPIDIwIOi9ruS4jeW+l+WQr+WKqO+8jEUxIOS/neaMgeacquWFs+mXreOAgiJ9LCJsb2dw
cm9icyI6bnVsbCwiZmluaXNoX3JlYXNvbiI6InN0b3AifV0sInVzYWdlIjp7InByb21wdF90b2tl
bnMiOjg4OTAsImNvbXBsZXRpb25fdG9rZW5zIjo4MTksInRvdGFsX3Rva2VucyI6OTcwOSwicHJv
bXB0X3Rva2Vuc19kZXRhaWxzIjp7ImNhY2hlZF90b2tlbnMiOjU1MDR9LCJwcm9tcHRfY2FjaGVf
aGl0X3Rva2VucyI6NTUwNCwicHJvbXB0X2NhY2hlX21pc3NfdG9rZW5zIjozMzg2fSwic3lzdGVt
X2ZpbmdlcnByaW50IjoiYWViNTY0MDFjYTc0ZTEyNzgyMWM0ZjkxMjZkY2I2NjkifQ==
````````
