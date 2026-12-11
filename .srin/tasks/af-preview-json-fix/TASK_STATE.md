# 原表预览JSON回读修复 — 统一源码与交付收口

进度：60%（单行产品修复、真实JSON红绿、原生独审及公司Fn12构建/扫描已完成；统一来源/主线CI与合并、新Fn发布及原笔UI恢复待完成）。

- 原字典v1六节点已VERIFIED并在PR27归档，不改变其310条命名模型记录/399UI/6空名/28入口与资料sha1ebd；本任务不是新增品牌映射、算法、公式、真实商家测试或客户端升级。
- 合成任务e82f87c37da84232adbae50a95a9c0b0原件上传成功、DRAFT/revision4/preview缓存count1已实际写入；UI报TASK_WORKSPACE_UNAVAILABLE。原因已用真实Core客户端JSON MockTransport先红复现：Python tuple经JSON成list，保存成功后严格比较误判；不将已写当未写重放。
- 唯一产品变化：保存entry前通过既有canonical+strict_json归一到真实wire形态，保留两层严格回读、摘要、容量、冻结与身份合同守卫。原Core actualefc只读排查无误套DRAFT/FROZEN，禁止为此放宽Core/权限或回退9a。
- P4作者唯一canonical贡献40b343fed271a04d3e51c36b8360e0c778dfb0ac（父a37），仅Functions两文件+CHANGELOG。Root在fresh main31abb6承接为8c031884b5ffd82d56b042a3c1590413254a87e0，Fns树5f5785aebb3f2fca5b99b297c4d95163ae6a3331；Core/Portal/employee树不变。已读完整Diff，未夹带其他源码。
- 原生独审回执D:/AI_DEV/artifacts/ops-platform-v2/p4-preview-json-independent-r1-20261211/review.json，SHA ddaff4a21171946d14a12af24f5242facaff22b55118efaac8d778712fc903ec；作者红2fail/反篡改pass→全文件33pass、prepared16pass/profile19pass，公司76项通过。均不替代SIT首次新preview路径验收。
- 公司Fn7cb5381d5d7914c0a8509722cbc46461588a03dc，父b88/tree6b7a11df4b6caad768591e3b2ca6b1b9808c6415，原服务branch、base6e；仅同两文件（公司test同步a37原有async-generator fixture）。BEE12/id1359332 SUCCESS，48实际镜像检查、PUSHED_VERIFIED、scan00/false/精确风险0；新manifest2df60ac917a2cbc2fe3f1fac1d23c4a6d74b9b03126e916000899f40b75552f2。
- Fn12固定回执D:/AI_DEV/artifacts/ops-platform-v2/p4-five-brand-unified-20261211/functions-build12-verified-receipt.json SHA b1357526c9e6517b921fbbe774901a45a70b6b79ee33f69a6ba15d4e2746acfe。未部署，当前LIVE仍b88/1046461；无重复构建/在途发布。
- 分工：Root唯一canonical/来源门禁；sources Agent仅新joint/af-preview-json-fix-source-8c03188证据；P4聊天唯一Fn公司构建/发布；Feishu聊天保留同File/nonce的原笔UI，获新运行态后正常恢复，不新任务/重复上传/重放或把缓存命中冒首次保存修复证明。
- 下一顺序：完整1796新来源与实际build receipts预核→Root正式--release/必要CI/主线merge→明确交P4唯一正常7cb发布→实际Pod/5profile/trust/旧b88退出→交Feishu原笔合法恢复/冻结/本人验收。Core/Portal沿用efc/14fe及当前HA，绝不新维护/DDL/密钥/权限/资源/客户端构建安装。
- 新DRAFT已存在，旧9a不再可业务回退；必要回退只可考虑保协议守卫的五profile b88及现成平台路径，不删任务/缓存或改trust制造可回退。

- 新完整映射与实际Fn12回执已由sources生成并预核，主控正式--release再次PASS1796；SourceOnly候选按字节还原，BUILT记录SHA e7a31558959a87d5294aa8eb7edfe985bdd23009b459654c89835065d534b318。Fns两文件实际company/source全字节相同，其余1794项保持；Root正在等元数据窄独审后统一push，不夹带新CorePortal构建。
