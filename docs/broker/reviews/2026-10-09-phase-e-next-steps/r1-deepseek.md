# R1 — DeepSeek 独立意见

日期：2026-10-09。官方 endpoint：`https://api.deepseek.com/chat/completions`；requested：`deepseek-chat`；returned：`deepseek-flash`。

输入见 [R1 packet](r1-input.md)，SHA-256 `5eb46ae43e707c82db4328cbb785605899f9b6bebc578d7c8c64673f17559fac`。以下正文保留原意见；Codex 采纳范围与分歧见[裁决](README.md#codex-裁决)。评审只讨论输入，没有运行构建、实验或测试。

原始正文：5305 bytes，SHA-256 `775adff9ece456deda00d69d76e7a7033511216b5acd21a6809477bdcc230cdb`。

## 完整意见

````````text
1) VERDICT: REVISE_NEXT_STEP

2) 前三个问题

A. 顺序合理性——**推断：大体合理，但第1步与第2步的依赖关系被写反了**。材料 Task 3b（L124、L128、L135）明确：reference 记录必须同时具备 Release 构建、LaunchServices 身份、一致的主线程测量模式、action-scoped fallback 样本、**WebKit ownership proof/artifact** 与 reference-machine 声明，缺一即 `blocked`。因此 XPC 归属不是"补文件"，而是 reference gate 的**前置条件**；在它未落地前反复跑 20 轮只会产出不可用于 reference 的样本。第1步（解锁桌面、重建 Release、short smoke、11步 GUI 走查、验证 debounce50）是**证实/待验证**：L236 记录 debounce50 的真实 WebView rerun 因锁屏失败，改后效果"尚未知"，属待验证。第3步（20轮）依赖第1、2步出口。第4步（E2）依赖 E1 closed（L52）。第5步（E3）依赖 E2 closed（L53）。可并行项：XPC 取证可行性验证与 debounce50 真实 rerun 可并行，二者互不依赖。

B. XPC 归属——**证实：当前是未实现机制**。L124 明说 runner 只证明 PPID descendants，无 source-bound WebKit XPC attribution artifact；L698-700 的 `processOwnershipScope` 实际值是 `tauri-app-ppid-descendants-only`，与 L128 要求的 `tauri-app-plus-webkit-xpc` 不符；L81-91 的 `requireProcessOwnershipEvidence` 要求 `phase-e-native-process-ownership-v1`、`status: pass`、`scope: tauri-app-plus-webkit-xpc`，当前无此 artifact。**待验证**：macOS 上普通权限能否可靠建立 WebKit XPC 与 App 的归属，材料未给出结论，不得断言某私有 API、进程名、时间关联或 PPID 可提供完整归属。

C. E1 冻结内容——**证实**：L19 要求 `result.subject`、`buildProfile: release`、`referenceMachine: true`、正整数 `sampleCount`、每项 §15.7 budget；L128 要求 bundle executable/Info.plist SHA-256、`launchMode: launchservices-app`、`readyTimestampSource: runner-observed`、`longTaskApi`、`processOwnershipScope`、XPC artifact、owned process-tree samples、`nativeReportChannel: tauri-ipc-file`、sample count、§15.7 summaries；L137 要求 source-bound bytes/SHA-256、nonce-bound IPC ready/final、controlled-exit、有序时间戳、root ownership、gate 内重算。**待验证**：debounce50 真实效果、20轮统计分母与暖冷窗口的具体定义，材料未冻结。

D. 浪费风险——**推断：存在**。L135 明说"no reference pass is claimed until the 20-run record also has real WebKit ownership evidence"；在 XPC 未落地前跑 20 轮，样本不可用于 reference，属流程实现与 OS 可行性未证却先跑完整轮次。最小里程碑：先做 XPC 可行性验证（见下），出口为"有/无可用归属证据"；同时完成 debounce50 真实 rerun 与 short smoke，出口为"改后真实效果已知"。

E. 阈值与计数——**证实**：L128 冻结 50ms 代理阈值，L1246 冻结搜索 p95 ≤ 100ms；L236 记录 debounce 由 75 改 50，属 current-source 修改，旧测试计数不能沿用。L238 双审均未关闭 E1 XPC、E2、E3 或终审；L234 明说双审意见不关闭任何 gate。

3) 推荐执行顺序表

| 工作 | 依赖 | 证据出口 |
|---|---|---|
| XPC 归属可行性验证（见4） | 无 | 有/无可用归属证据，二选一明确 |
| 解锁桌面、重建 Release、short smoke、11步 GUI 走查、debounce50 真实 rerun | 无（可与上并行） | 改后真实效果已知；short smoke 非 20-run 正式证据 |
| 冻结 E1 测量条件（source/build/fixture/reference/统计/暖冷/进程身份/清理/raw artifact） | 上两项出口 | 冻结记录，含 limitation |
| 正式 20 轮 native 参考测量 | XPC 出口为"有"且冻结完成 | 搜索 p95 ≤ 100ms 且全部冻结预算通过才关 E1 |
| E2：disk-full/WebView faults、8小时长跑、Windows | E1 closed | 每场景 expected/actual/cleanup/result |
| E3：升级/回滚/兼容/SBOM/签名公证、同候选 CC/DS 终审 | E2 closed | 同候选双审；external 等已批准输入 |

4) XPC 可行性分支与缺失输入

候选途径一：**App 侧自证**——由被测 Release App 在启动时通过自身可用的公开接口枚举其 WebView 相关子进程/连接，输出 source-bound artifact。成功出口：artifact 满足 `phase-e-native-process-ownership-v1`、`status: pass`、`scope: tauri-app-plus-webkit-xpc`，且能被 gate 重算。失败出口：App 无法在普通权限下枚举，明确记 `blocked`。

候选途径二：**runner 侧受限取证**——runner 在普通权限下用系统公开工具建立归属，输出同 schema artifact。成功/失败出口同上。

普通权限不可证明时：**保持既有标准，不自行授权 privilege/VM/修改门禁**；将 E1 reference 记为 `blocked`，理由为"无可用 WebKit XPC 归属证据"，并保留 raw 证据。缺失输入：macOS 上普通权限可用的归属机制是否存在、其输出能否满足 schema、能否被 gate 重算——材料均未给出，属待验证。

5) 对用户最关键的一句话：**在 WebKit XPC 归属机制被证实可用之前，不要跑正式 20 轮——先做 XPC 可行性验证与 debounce50 真实 rerun，二者出口明确后再冻结 E1 测量条件。**
````````

## 原始回执

````````json
{
  "status": "COMPLETE",
  "requested_model": "deepseek-chat",
  "returned_model": "deepseek-flash",
  "response_id": "2abdd513-95aa-447d-97cf-01364a10194d",
  "finish_reason": "stop",
  "usage": {
    "prompt_tokens": 5537,
    "completion_tokens": 1454,
    "total_tokens": 6991,
    "prompt_tokens_details": {
      "cached_tokens": 0
    },
    "prompt_cache_hit_tokens": 0,
    "prompt_cache_miss_tokens": 5537
  },
  "packet_sha256": "5eb46ae43e707c82db4328cbb785605899f9b6bebc578d7c8c64673f17559fac",
  "response_bytes": 5813,
  "response_sha256": "89f3ccaedb14874ad673180f70dfa42ae834ce8e008e4f580e1d8016828ce624",
  "elapsed_seconds": 8.05
}
````````

## 原始响应封存

原始 `deepseek-response.json`：5813 bytes，SHA-256 `89f3ccaedb14874ad673180f70dfa42ae834ce8e008e4f580e1d8016828ce624`；以下 base64 可解码恢复原始响应字节。只封存响应，不包含请求脚本或凭据。

````````base64
eyJpZCI6IjJhYmRkNTEzLTk1YWEtNDQ3ZC05N2NmLTAxMzY0YTEwMTk0ZCIsIm9iamVjdCI6ImNo
YXQuY29tcGxldGlvbiIsImNyZWF0ZWQiOjE3OTE1MzE3MjMsIm1vZGVsIjoiZGVlcHNlZWstZmxh
c2giLCJjaG9pY2VzIjpbeyJpbmRleCI6MCwibWVzc2FnZSI6eyJyb2xlIjoiYXNzaXN0YW50Iiwi
Y29udGVudCI6IjEpIFZFUkRJQ1Q6IFJFVklTRV9ORVhUX1NURVBcblxuMikg5YmN5LiJ5Liq6Zeu
6aKYXG5cbkEuIOmhuuW6j+WQiOeQhuaAp+KAlOKAlCoq5o6o5pat77ya5aSn5L2T5ZCI55CG77yM
5L2G56ysMeatpeS4juesrDLmraXnmoTkvp3otZblhbPns7vooqvlhpnlj43kuoYqKuOAguadkOaW
mSBUYXNrIDNi77yITDEyNOOAgUwxMjjjgIFMMTM177yJ5piO56Gu77yacmVmZXJlbmNlIOiusOW9
leW/hemhu+WQjOaXtuWFt+WkhyBSZWxlYXNlIOaehOW7uuOAgUxhdW5jaFNlcnZpY2VzIOi6q+S7
veOAgeS4gOiHtOeahOS4u+e6v+eoi+a1i+mHj+aooeW8j+OAgWFjdGlvbi1zY29wZWQgZmFsbGJh
Y2sg5qC35pys44CBKipXZWJLaXQgb3duZXJzaGlwIHByb29mL2FydGlmYWN0Kiog5LiOIHJlZmVy
ZW5jZS1tYWNoaW5lIOWjsOaYju+8jOe8uuS4gOWNsyBgYmxvY2tlZGDjgILlm6DmraQgWFBDIOW9
kuWxnuS4jeaYr1wi6KGl5paH5Lu2XCLvvIzogIzmmK8gcmVmZXJlbmNlIGdhdGUg55qEKirliY3n
va7mnaHku7YqKu+8m+WcqOWug+acquiQveWcsOWJjeWPjeWkjei3kSAyMCDova7lj6rkvJrkuqfl
h7rkuI3lj6/nlKjkuo4gcmVmZXJlbmNlIOeahOagt+acrOOAguesrDHmraXvvIjop6PplIHmoYzp
naLjgIHph43lu7ogUmVsZWFzZeOAgXNob3J0IHNtb2tl44CBMTHmraUgR1VJIOi1sOafpeOAgemq
jOivgSBkZWJvdW5jZTUw77yJ5pivKiror4Hlrp4v5b6F6aqM6K+BKirvvJpMMjM2IOiusOW9lSBk
ZWJvdW5jZTUwIOeahOecn+WuniBXZWJWaWV3IHJlcnVuIOWboOmUgeWxj+Wksei0pe+8jOaUueWQ
juaViOaenFwi5bCa5pyq55+lXCLvvIzlsZ7lvoXpqozor4HjgILnrKwz5q2l77yIMjDova7vvInk
vp3otZbnrKwx44CBMuatpeWHuuWPo+OAguesrDTmraXvvIhFMu+8ieS+nei1liBFMSBjbG9zZWTv
vIhMNTLvvInjgILnrKw15q2l77yIRTPvvInkvp3otZYgRTIgY2xvc2Vk77yITDUz77yJ44CC5Y+v
5bm26KGM6aG577yaWFBDIOWPluivgeWPr+ihjOaAp+mqjOivgeS4jiBkZWJvdW5jZTUwIOecn+Wu
niByZXJ1biDlj6/lubbooYzvvIzkuozogIXkupLkuI3kvp3otZbjgIJcblxuQi4gWFBDIOW9kuWx
nuKAlOKAlCoq6K+B5a6e77ya5b2T5YmN5piv5pyq5a6e546w5py65Yi2KirjgIJMMTI0IOaYjuiv
tCBydW5uZXIg5Y+q6K+B5piOIFBQSUQgZGVzY2VuZGFudHPvvIzml6Agc291cmNlLWJvdW5kIFdl
YktpdCBYUEMgYXR0cmlidXRpb24gYXJ0aWZhY3TvvJtMNjk4LTcwMCDnmoQgYHByb2Nlc3NPd25l
cnNoaXBTY29wZWAg5a6e6ZmF5YC85pivIGB0YXVyaS1hcHAtcHBpZC1kZXNjZW5kYW50cy1vbmx5
YO+8jOS4jiBMMTI4IOimgeaxgueahCBgdGF1cmktYXBwLXBsdXMtd2Via2l0LXhwY2Ag5LiN56ym
77ybTDgxLTkxIOeahCBgcmVxdWlyZVByb2Nlc3NPd25lcnNoaXBFdmlkZW5jZWAg6KaB5rGCIGBw
aGFzZS1lLW5hdGl2ZS1wcm9jZXNzLW93bmVyc2hpcC12MWDjgIFgc3RhdHVzOiBwYXNzYOOAgWBz
Y29wZTogdGF1cmktYXBwLXBsdXMtd2Via2l0LXhwY2DvvIzlvZPliY3ml6DmraQgYXJ0aWZhY3Tj
gIIqKuW+hemqjOivgSoq77yabWFjT1Mg5LiK5pmu6YCa5p2D6ZmQ6IO95ZCm5Y+v6Z2g5bu656uL
IFdlYktpdCBYUEMg5LiOIEFwcCDnmoTlvZLlsZ7vvIzmnZDmlpnmnKrnu5nlh7rnu5PorrrvvIzk
uI3lvpfmlq3oqIDmn5Dnp4HmnIkgQVBJ44CB6L+b56iL5ZCN44CB5pe26Ze05YWz6IGU5oiWIFBQ
SUQg5Y+v5o+Q5L6b5a6M5pW05b2S5bGe44CCXG5cbkMuIEUxIOWGu+e7k+WGheWuueKAlOKAlCoq
6K+B5a6eKirvvJpMMTkg6KaB5rGCIGByZXN1bHQuc3ViamVjdGDjgIFgYnVpbGRQcm9maWxlOiBy
ZWxlYXNlYOOAgWByZWZlcmVuY2VNYWNoaW5lOiB0cnVlYOOAgeato+aVtOaVsCBgc2FtcGxlQ291
bnRg44CB5q+P6aG5IMKnMTUuNyBidWRnZXTvvJtMMTI4IOimgeaxgiBidW5kbGUgZXhlY3V0YWJs
ZS9JbmZvLnBsaXN0IFNIQS0yNTbjgIFgbGF1bmNoTW9kZTogbGF1bmNoc2VydmljZXMtYXBwYOOA
gWByZWFkeVRpbWVzdGFtcFNvdXJjZTogcnVubmVyLW9ic2VydmVkYOOAgWBsb25nVGFza0FwaWDj
gIFgcHJvY2Vzc093bmVyc2hpcFNjb3BlYOOAgVhQQyBhcnRpZmFjdOOAgW93bmVkIHByb2Nlc3Mt
dHJlZSBzYW1wbGVz44CBYG5hdGl2ZVJlcG9ydENoYW5uZWw6IHRhdXJpLWlwYy1maWxlYOOAgXNh
bXBsZSBjb3VudOOAgcKnMTUuNyBzdW1tYXJpZXPvvJtMMTM3IOimgeaxgiBzb3VyY2UtYm91bmQg
Ynl0ZXMvU0hBLTI1NuOAgW5vbmNlLWJvdW5kIElQQyByZWFkeS9maW5hbOOAgWNvbnRyb2xsZWQt
ZXhpdOOAgeacieW6j+aXtumXtOaIs+OAgXJvb3Qgb3duZXJzaGlw44CBZ2F0ZSDlhoXph43nrpfj
gIIqKuW+hemqjOivgSoq77yaZGVib3VuY2U1MCDnnJ/lrp7mlYjmnpzjgIEyMOi9rue7n+iuoeWI
huavjeS4juaaluWGt+eql+WPo+eahOWFt+S9k+WumuS5ie+8jOadkOaWmeacquWGu+e7k+OAglxu
XG5ELiDmtarotLnpo47pmanigJTigJQqKuaOqOaWre+8muWtmOWcqCoq44CCTDEzNSDmmI7or7Rc
Im5vIHJlZmVyZW5jZSBwYXNzIGlzIGNsYWltZWQgdW50aWwgdGhlIDIwLXJ1biByZWNvcmQgYWxz
byBoYXMgcmVhbCBXZWJLaXQgb3duZXJzaGlwIGV2aWRlbmNlXCLvvJvlnKggWFBDIOacquiQveWc
sOWJjei3kSAyMCDova7vvIzmoLfmnKzkuI3lj6/nlKjkuo4gcmVmZXJlbmNl77yM5bGe5rWB56iL
5a6e546w5LiOIE9TIOWPr+ihjOaAp+acquivgeWNtOWFiOi3keWujOaVtOi9ruasoeOAguacgOWw
j+mHjOeoi+eike+8muWFiOWBmiBYUEMg5Y+v6KGM5oCn6aqM6K+B77yI6KeB5LiL77yJ77yM5Ye6
5Y+j5Li6XCLmnIkv5peg5Y+v55So5b2S5bGe6K+B5o2uXCLvvJvlkIzml7blrozmiJAgZGVib3Vu
Y2U1MCDnnJ/lrp4gcmVydW4g5LiOIHNob3J0IHNtb2tl77yM5Ye65Y+j5Li6XCLmlLnlkI7nnJ/l
rp7mlYjmnpzlt7Lnn6VcIuOAglxuXG5FLiDpmIjlgLzkuI7orqHmlbDigJTigJQqKuivgeWunioq
77yaTDEyOCDlhrvnu5MgNTBtcyDku6PnkIbpmIjlgLzvvIxMMTI0NiDlhrvnu5PmkJzntKIgcDk1
IOKJpCAxMDBtc++8m0wyMzYg6K6w5b2VIGRlYm91bmNlIOeUsSA3NSDmlLkgNTDvvIzlsZ4gY3Vy
cmVudC1zb3VyY2Ug5L+u5pS577yM5pen5rWL6K+V6K6h5pWw5LiN6IO95rK/55So44CCTDIzOCDl
j4zlrqHlnYfmnKrlhbPpl60gRTEgWFBD44CBRTLjgIFFMyDmiJbnu4jlrqHvvJtMMjM0IOaYjuiv
tOWPjOWuoeaEj+ingeS4jeWFs+mXreS7u+S9lSBnYXRl44CCXG5cbjMpIOaOqOiNkOaJp+ihjOmh
uuW6j+ihqFxuXG58IOW3peS9nCB8IOS+nei1liB8IOivgeaNruWHuuWPoyB8XG58LS0tfC0tLXwt
LS18XG58IFhQQyDlvZLlsZ7lj6/ooYzmgKfpqozor4HvvIjop4E077yJIHwg5pegIHwg5pyJL+aX
oOWPr+eUqOW9kuWxnuivgeaNru+8jOS6jOmAieS4gOaYjuehriB8XG58IOino+mUgeahjOmdouOA
gemHjeW7uiBSZWxlYXNl44CBc2hvcnQgc21va2XjgIExMeatpSBHVUkg6LWw5p+l44CBZGVib3Vu
Y2U1MCDnnJ/lrp4gcmVydW4gfCDml6DvvIjlj6/kuI7kuIrlubbooYzvvIkgfCDmlLnlkI7nnJ/l
rp7mlYjmnpzlt7Lnn6XvvJtzaG9ydCBzbW9rZSDpnZ4gMjAtcnVuIOato+W8j+ivgeaNriB8XG58
IOWGu+e7kyBFMSDmtYvph4/mnaHku7bvvIhzb3VyY2UvYnVpbGQvZml4dHVyZS9yZWZlcmVuY2Uv
57uf6K6hL+aaluWGty/ov5vnqIvouqvku70v5riF55CGL3JhdyBhcnRpZmFjdO+8iSB8IOS4iuS4
pOmhueWHuuWPoyB8IOWGu+e7k+iusOW9le+8jOWQqyBsaW1pdGF0aW9uIHxcbnwg5q2j5byPIDIw
IOi9riBuYXRpdmUg5Y+C6ICD5rWL6YePIHwgWFBDIOWHuuWPo+S4ulwi5pyJXCLkuJTlhrvnu5Pl
rozmiJAgfCDmkJzntKIgcDk1IOKJpCAxMDBtcyDkuJTlhajpg6jlhrvnu5PpooTnrpfpgJrov4fm
iY3lhbMgRTEgfFxufCBFMu+8mmRpc2stZnVsbC9XZWJWaWV3IGZhdWx0c+OAgTjlsI/ml7bplb/o
t5HjgIFXaW5kb3dzIHwgRTEgY2xvc2VkIHwg5q+P5Zy65pmvIGV4cGVjdGVkL2FjdHVhbC9jbGVh
bnVwL3Jlc3VsdCB8XG58IEUz77ya5Y2H57qnL+Wbnua7mi/lhbzlrrkvU0JPTS/nrb7lkI3lhazo
r4HjgIHlkIzlgJnpgIkgQ0MvRFMg57uI5a6hIHwgRTIgY2xvc2VkIHwg5ZCM5YCZ6YCJ5Y+M5a6h
77ybZXh0ZXJuYWwg562J5bey5om55YeG6L6T5YWlIHxcblxuNCkgWFBDIOWPr+ihjOaAp+WIhuaU
r+S4jue8uuWksei+k+WFpVxuXG7lgJnpgInpgJTlvoTkuIDvvJoqKkFwcCDkvqfoh6ror4EqKuKA
lOKAlOeUseiiq+a1iyBSZWxlYXNlIEFwcCDlnKjlkK/liqjml7bpgJrov4foh6rouqvlj6/nlKjn
moTlhazlvIDmjqXlj6PmnprkuL7lhbYgV2ViVmlldyDnm7jlhbPlrZDov5vnqIsv6L+e5o6l77yM
6L6T5Ye6IHNvdXJjZS1ib3VuZCBhcnRpZmFjdOOAguaIkOWKn+WHuuWPo++8mmFydGlmYWN0IOa7
oei2syBgcGhhc2UtZS1uYXRpdmUtcHJvY2Vzcy1vd25lcnNoaXAtdjFg44CBYHN0YXR1czogcGFz
c2DjgIFgc2NvcGU6IHRhdXJpLWFwcC1wbHVzLXdlYmtpdC14cGNg77yM5LiU6IO96KKrIGdhdGUg
6YeN566X44CC5aSx6LSl5Ye65Y+j77yaQXBwIOaXoOazleWcqOaZrumAmuadg+mZkOS4i+aemuS4
vu+8jOaYjuehruiusCBgYmxvY2tlZGDjgIJcblxu5YCZ6YCJ6YCU5b6E5LqM77yaKipydW5uZXIg
5L6n5Y+X6ZmQ5Y+W6K+BKirigJTigJRydW5uZXIg5Zyo5pmu6YCa5p2D6ZmQ5LiL55So57O757uf
5YWs5byA5bel5YW35bu656uL5b2S5bGe77yM6L6T5Ye65ZCMIHNjaGVtYSBhcnRpZmFjdOOAguaI
kOWKny/lpLHotKXlh7rlj6PlkIzkuIrjgIJcblxu5pmu6YCa5p2D6ZmQ5LiN5Y+v6K+B5piO5pe2
77yaKirkv53mjIHml6LmnInmoIflh4bvvIzkuI3oh6rooYzmjojmnYMgcHJpdmlsZWdlL1ZNL+S/
ruaUuemXqOemgSoq77yb5bCGIEUxIHJlZmVyZW5jZSDorrDkuLogYGJsb2NrZWRg77yM55CG55Sx
5Li6XCLml6Dlj6/nlKggV2ViS2l0IFhQQyDlvZLlsZ7or4Hmja5cIu+8jOW5tuS/neeVmSByYXcg
6K+B5o2u44CC57y65aSx6L6T5YWl77yabWFjT1Mg5LiK5pmu6YCa5p2D6ZmQ5Y+v55So55qE5b2S
5bGe5py65Yi25piv5ZCm5a2Y5Zyo44CB5YW26L6T5Ye66IO95ZCm5ruh6LazIHNjaGVtYeOAgeiD
veWQpuiiqyBnYXRlIOmHjeeul+KAlOKAlOadkOaWmeWdh+acque7meWHuu+8jOWxnuW+hemqjOiv
geOAglxuXG41KSDlr7nnlKjmiLfmnIDlhbPplK7nmoTkuIDlj6Xor53vvJoqKuWcqCBXZWJLaXQg
WFBDIOW9kuWxnuacuuWItuiiq+ivgeWunuWPr+eUqOS5i+WJje+8jOS4jeimgei3keato+W8jyAy
MCDova7igJTigJTlhYjlgZogWFBDIOWPr+ihjOaAp+mqjOivgeS4jiBkZWJvdW5jZTUwIOecn+Wu
niByZXJ1bu+8jOS6jOiAheWHuuWPo+aYjuehruWQjuWGjeWGu+e7kyBFMSDmtYvph4/mnaHku7bj
gIIqKiJ9LCJsb2dwcm9icyI6bnVsbCwiZmluaXNoX3JlYXNvbiI6InN0b3AifV0sInVzYWdlIjp7
InByb21wdF90b2tlbnMiOjU1MzcsImNvbXBsZXRpb25fdG9rZW5zIjoxNDU0LCJ0b3RhbF90b2tl
bnMiOjY5OTEsInByb21wdF90b2tlbnNfZGV0YWlscyI6eyJjYWNoZWRfdG9rZW5zIjowfSwicHJv
bXB0X2NhY2hlX2hpdF90b2tlbnMiOjAsInByb21wdF9jYWNoZV9taXNzX3Rva2VucyI6NTUzN30s
InN5c3RlbV9maW5nZXJwcmludCI6ImFlYjU2NDAxY2E3NGUxMjc4MjFjNGY5MTI2ZGNiNjY5In0=
````````
