# 腾讯有数平台数据字典 — 当前任务

整体进度：83%（①②③④⑤已VERIFIED；⑥联合源码已合并，公司Core/Portal候选已本地验证并正在独审交付；SIT尚未切换或验收）。
状态：IN_PROGRESS_JOINT_RELEASE；本人已明确恢复并协调五品牌+通知+字典联合交付，仍未报100%。

## 目标、范围与授权
- 本轮只做腾讯有数资料核实、存储版本、接口、管理中心页面与验收。复用/admin/cockpit/dictionary，不展示或加载品牌。品牌测试、映射、公式后续。
- 实施和本轮SIT范围已获授权，不重复申请；用户另已批准仅本机临时测试证书/密钥。腾讯后台仅元数据只读，不操作真实品牌值或配置，不导出凭据。
- 顺序①范围→②依据→③存储版本→④接口页面→⑤本地验收→⑥交付/SIT；原工作区未提交内容和其他任务保留。

## 已完成并核实
- ①②：实际八栏、28个授权可见候选入口全部首访并复核12项缺口；399次页面标签、310次有名/6次空名模型配置，非唯一指标数。7份完整配置响应仅指这7次响应，不是平台全集。两未配源、父图歧义、角色与属性未知保留，4处定义和1处粒度逐项确认，2条交易公告概念独立保存。
- 来源冻结：frozen/node2-with-transaction-help-v2/的18项来源及清单；清单SHA256 88f74f6f405bd8d2660f8ecb0d979d5467919af406befb2de398a459df23b763；node2验收及补充公告验收已过。
- ③：分离UI出现与模型身份、来源/空值/覆盖、不可变版本及完整摘要；无新DB、迁移、权限或取数服务。目录SHA256 1ebdaa3fb499a49cfced4eea1b278e88a692290b15d704ef6a9e1a60a25ff61a；来源逐项审计与实际后端Diff复审通过。
- ④⑤：页面栏目/入口筛选、名称和模型ID搜索、详情/来源、版本、未配源和未知状态；接口管理员200、匿名401、员工403、非法参数400、未知版本/入口404、筛选保留全版本摘要。12项UI专项通过；固定145989d的真实Core+Portal合成登录浏览器走通原管理入口、错误恢复、窄屏详情，未用公司/腾讯业务数据。桌面及390窄屏无横向溢出；深色系统偏好保留既有浅色管理界面。
- 主线先后纳入a406295与1c368d4；字典UI/数据/handler字节不变。主控最新前端752通过/12跳过、类型与构建通过；Core/OpenAPI交汇专项通过；四项Go字典测试已补入构建必跑清单，baseplatform专项0.943s通过；上游配置15项17.326s通过。
- 独立候选清单复用原校验，P4清单不覆盖，只有两个固定kind/path，完整三组件blob/mode唯一匹配；零/多匹配拒绝，旧prepare/release默认与全部公司/BEE/digest门禁不变。52项新旧测试及独审通过，实际1748映射+772历史基础校验通过。SOURCE_ONLY不代表release。
- PR20已正式合并：https://github.com/srinnnn/ops-platform-v2/pull/20 。评审头6d970792b0bd55e2ded74de1b8a143d0f61b6fa1；CI run48717812180五项全部success；实核远端main eea2674f8ceda6f6d297ef5d4ab728567535e162，整tree与已测头一致。

## ⑥已准备与尚未完成
- 最新本人授权已直接read_thread核实：飞书聊天中“允许协调，统一五品牌版本”及“还需要协调数据字典，也已经要开始构建部署”。原等待/暂停条件已解除。本任务唯一负责联合Core/Portal canonical PR、公司构建与发布；P4聊天唯一Functions；飞书聊天协调HA/回退与本人消息验收。公司构建串行，Functions先固定交还窗口；无在途时才触发我方，不盲停、不重复起包。
- 通知业务提交1a9a027已无冲突cherry-pick为391f2ec，联合Core/Portal实测782前端通过/12跳过、类型/构建3.70s通过；Core通知+平台验收+字典34.847s、OpenAPI0.462s，整包OpenAPI测试0.976s过，生成库存完全一致；联合后端/前端回归复审无阻断，无新增表/列/迁移。
- P4唯一cwd业务提交bba81ee已仅合两文件为ac098213dcff0fe8119c704943befb7400acba55，未合其状态/旧映射。Functions整tree bbea8611c1ee5f03a2ae04d12622dec3276f223b与原bba完全一致，Core/Portal部分相对391未变。尚待唯一Functions负责人确认排期适配最终源码与配置后再一次固定canonical清单，不抢推重复CI。
- 已仅只读通过Ego空间8实取联合相关Core30/Portal14路径，固定当前公司e81b466/4e477；快照joint-20261211/company-live/（Core16已存在/14新增，Portal11已存在/3新增），包含每文件last_commit/blob/模式/实算SHA。公司既有本人通知runtime必须比较原文后判no-op/差量，不重复套旧patch。
- HA协调者fresh只读：当前Core完整9a9b3f49694d33ff118f7f1806adbdd69dabbfa8，config_digest400d95ce003488e545f90fb93a185277c00c991fe9f84af00696e87e9f22bfe1，schema0008_audit_dashboard，DB指纹4db16ad7d5ebac40a93cdf2d5bd6f3375d89e4baac585a4a6f91576cc33756cb。通知PENDING/CLAIMED、occupied_gates、有效执行租约、occupied_account_locks当前均0；锁表保留3空占用行，不得删除或误当3在途。以上不是未来写前证明，停旧后须再读。
- 可复用维护制品d02cb065846f0d64f29aa8d4fc011246ddb537d5a9ea1e6c8e30420cbf374261仅空闲健康/业务503，无Core进程/DB/自动renew；不得用A21自动续旧源。原维护授权覆盖本次SIT固定新旧程序/非秘密配置经现成文件管理放置、核hash/DB、停全部旧进程后显式renew和短时切换/异常回退；不含SQL改HA、新密钥、资源或迁移。原9a续登不证明联合源。唯一写入者主控，未做维护写。
- 真实回退前驱必须当前9a，原程序本地core108-original-artifacts/ops-core SHA91ae2b853d69b6765c1d92e85ffa849d6490a26f719ca90094d4fccf4bb8293a（33888400B）；原非秘密config rawSHA36b546d54071f13d2e2d97ad10f8590cf3fa37e6524368d4e0cf68b2825895ce。rawSHA不等于规范HA config_digest；d1d/R112/e81均不得冒当前回退前驱。新维护包待实际联合BEE制品，不能套旧维护包角色或旧一次性写命令。
- 字典原产品source aeaabcb90d8c808c6a8c4aeaa8b34df4e0c38774；现联合产品source349c399848b6a82fff8adcccaee64f9c0a480991、合并main49d50dc；当前交付支codex/tencent-dictionary-release-49d50dc，从本次已核main派生，不在已合旧支继续开发。
- company-package-v3：Core17文件，最新只读父e81b46670be379deb55b8db366abab76e460f2d2；Portal7文件，父4e4777c388c91b1a53bc94c1165c4596484aa815。3方合并、last_commit守护、旧代码/129接口/配置保全与v3独立变化复审通过；v2证据保留，新增脚本仅5行字典必跑项。
- 本任务公司写入=NOT_RUN，BEE触发=NOT_RUN，新SIT部署/验收=NOT_RUN。准备包不是实际公司构建成功。当前SIT只读Core9a9b3f4、2副本，目标平台字典接口404，不能冒称已上线。
- 当前外部事实：共享P4批次Core115/e81与Portal90/4e构建成功，但均不是本次联合构建。本人已明确恢复协调五品牌，并追加AF全流程提速；各线正在固定最终源码，约定不抢起公司构建。历史Functions失败与回退由唯一Functions负责人处理，保留五trust。Core114旧配置守卫失败已被115修复，不再当当前阻塞。
- 当前顺序：AF接口核对已完成，Core仅适配派发准备门禁及AF列表；Portal补齐一次上传/冻结及必要既有依赖、精确代理，保留通知/其他品牌。AF Functions与员工机由P4负责人独占实现后交唯一提交，主控统一合入canonical；公司Functions完成后交回Core/Portal串行构建窗口。最终源码固定后重新生成来源映射、独审和CI，不套中间17+7或30+14包。

## 现场与证据
- 开发树C:/Users/18092/.codex/worktrees/tencent-dictionary/ops-platform-v2；本文件是本任务状态。上游根TASK_STATE.md的P4记录原样保留，避免互相覆盖。
- 证据根C:/Users/18092/ego/tencent-inventory-20261211/。关键回执：node3-source-audit.json、node3-code-review.json、node4-main-checks.json、node5-local-checks.json、node5-main-merge-regression.json、node6-candidate-selection-review.json、node6-company-code-review-v3.json、node6-delivery-state.json。
- 本轮测试服务已停，19443/19444无监听；本轮Ego空间6/7已结束，未触其他聊天空间。临时编译产物清理两次被自动策略拦截，仅回“blocked by policy”，原因未知；产物实查保留，未绕过、未删源码/DB/记录/证据，也未为清理申请新资源。

## 当前联合适配节点
- 远端main本次再读仍eea2674；本地ac098；未推新联合分支/PR/CI，未公司写/构建/发布。
- AF固定源e5255d50f18c74000acb222e0eefcbc14f00d150，仅精准迁入业务差量；旧元数据与旧完整文件不得覆盖当前联合实现。接口核对af-core-interface.json/af-portal-interface.json已完成，不是实现验收。Core采用旧Go严格语义：缺字段兼容、显式null拒绝、summary与payload.task独立AND；不恢复旧统计实现。
- 公司AF基线经Ego空间8实际回读Core7路径与Portal36路径（34存在、2新增），保content SHA/blob/last_commit/mode于joint-20261211/af-company-live/。Portal按公司已有AF代理资产保全5品牌与默认拒绝，不仅增加孤立路由。
- 并行写入边界：backend Agent仅4个AF Core文件；delivery_check Agent仅frontend；sources Agent仅来源校验脚本与相关测试；主控负责合并、状态、最终候选与交付。AF Functions/employee-agent由P4聊天独占，不与本地Agent重叠。
- AF Core4文件实现及作者18.099s/独审17.931s专项通过；来源门禁3文件60项170.142s、独审20项49.331s通过；默认master不变，只额外接纳现有专用branch，三项source_only约束严格限定批准分支/路径/kind，不增加删除豁免或放宽其他保全。主控补6项公司必跑与4prefix、严格冻结契约，中英文交付规则同步；均经后端独审。
- Portal本轮实际1031通过/12跳过（152.99s），types/base构建、native代理1集成测试通过；当前独立复审与真实浏览器页面验收准备中。公司路径已补读全部本次scope，Core35/Portal60，快照additional-company-live/；公司现有AF安全测试修复保全，准备包不算交付成功。
- 主控联合baseplatform Core回归发现慢客户端通知1项失败（core28.579s、OpenAPI0.927s通过），同用例隔离7.470s通过但不算全组通过；Feishu独审指出当前canonical漏合旧AF已存在的SQLite fixture保活增量，公司e81实际已包含。sources线正做确定性无keeper红/有keeper绿及同组回归，只修本机测试，不改worker/ACK/生产连接池。原FAIL日志保留。
- AF真实商家性能<=60秒仍未验证，由AF负责人在最终版本就绪后唯一申请真实数据测试授权。员工机构建安装暂停不变；字典不参与品牌测试、映射与公式。

## 最新联合核实
- P4业务唯一614a07020bba5b70cb12c07828ae1afa57918ea1已合为8e78e923bb7120650bcf0d65c318f2293cc4c141，仅Functions/employee-agent41件，安装包和0.3版本资产未替换。Functions公司39b构建10/id1359046真实失败：镜像runtime48检查已通过，入库publisher遇宿主Python3.6 API不兼容；唯一owner已独审修CI两文件为b88d7d2c82c4e6a0e5e3ec6c29feeb5057d93336，下一必要构建仍由其负责。未部署，10旧镜像不当入库完成。
- 主控本轮真实浏览器沿员工入口走TaskLaunch→AF准备→一次上传→选表/Price Flag→预览→列筛选→再预览→保存为模板导航带入配置，取消而未持久保存。资源记录1次上传/1次列值/2次预览；390窄屏无全局横向溢出，表格本身可横滚，深色偏好保原批准浅色。证据af-ui-browser-acceptance.json及4张已亲看截图。仅合成UI，不是SIT/真实算法/性能/冻结执行通过。临时PID7392身份核实后已停，19687/19688监听0。
- SQLite仅测试夹具+41行已红绿实测及独审，修后文件与公司e81全字节相同；原联合回归Core25.812s、OpenAPI1.013s全过。原FAIL保留，不改生产worker/ACK/单连接，也不给公司重复patch。
- Portal独审发现模板Core缺口，已恢复公司e81既有13件（7文件exact、只显式migrate、不自动迁移），本地模板14通过/3明确skip、真实PortalTS→临时Core HTTP回读通过，正独审。现成PG16.15本轮已不可用，不搭新环境，不把旧PG通过当本轮实绩。复审抓到WorkflowPreset未被必跑regex选中，主控已补精确前缀，等复查。
- Feishu fresh只读亲验SIT只有0018_workflow_templates，无0026且workflow_templates无preset列；旧‘联合全无schema差量’已纠正，字典本身依旧无DDL。0026是AF参数模板的独立现有迁移依赖，不套原维护授权；待完整方案/必要复审后向本人一次说明新增DDL，当前绝未执行。旧9a源码已离线证实认识0026且模板两模块与本次exact，仅证明源级兼容，不冒实际二进制回退演练。
- 已从实际公司Git对象新建仅本机独立Core/Portal候选工作树 tencent-joint-company-core/ops-core（e81）、tencent-joint-company-portal/ops-portal（4e），均已附本聊天，尚无产品修改/提交/推送。原别人的工作树保持干净，不因commit-graph warning改图/对象；使用NO_LAZY_FETCH/NO_REPLACE只读核实。
## 固定源码与最后本地门禁
- 联合产品提交349c399848b6a82fff8adcccaee64f9c0a480991已固定，包含通知、字典、五品牌、AF准备冻结及完整模板恢复。Functions组件树与614/8e原审提交一致。字典目录SHA仍1ebdaa3fb499a49cfced4eea1b278e88a692290b15d704ef6a9e1a60a25ff61a。
- 主控最后本地实际：Core base53 required逐项存在/选中；Core45.243s、cmd/core1.495s、OpenAPI1.070s全部PASS；scripts完整84项155.692s PASS。前端1031 PASS/12skip、types/build/native代理与浏览器本轮结果如前。PG/旧固定二进制3项仍明确skip，不算通过。
- 从该已提交产品生成字典独立candidate，完整1796映射+772历史基础实核通过；Functions目标只设已批专用literal branch，状态SOURCE_FIXED/PENDING，不冒已release。P4原清单未改。没有将任何公司构建/镜像写入source-only候选。
- 公司Core/Portal独立树正在逐文件最终适配和全公司本地验证，唯一Functions构建窗口已交回：b88/BEE11(id1359058) SUCCESS、实际48 runtime检查PASS，扫描00/0漏洞；完整manifest 9b170d5ec89f88e3da1b17dba223a259b160b2a3d1fb10e36d194d24c99551c8已核入库。原runtime/publication/archive独立文件未下载不报取得。SIT部署/所有新Pod/profile/真实业务未验。
- SIT21项真实账本版本已只读提取，后续按本次CLI和最终受控配置排他核对，不能因编号空洞猜缺其他迁移。新增0026授权仍未请求/执行，待具体制品和回退方案可审后一次说明。9a/ec9只可在放行新协议业务前、无新DRAFT/新3及UNKNOWN/在途时作为条件回退；出现新协议数据后不旧版恢复业务，不DROP列/删账本/删任务或回两trust。
## 最新审批与执行状态
- 已通过read_thread直接核实飞书聊天本人userMessage 01a263f1-bfcb-70e1-902c-06e05ed2cb5e“确认同意审批”，上一final明确等待联合构建及数据库变更审批；仅将该批准应用于本次SIT0026 nullable TEXT preset和对应账本，不外推其他迁移/删除/权限/密钥/trust/新商家/安装，批准不等于执行。原话和范围见0026-human-approval-readback.json；同范围不再问。
- PR25已实际合并49d50dc1aff97becbaa2492b71ba6730222bdbf4，五项CI run48732469928全success；远端main和整tree亲核等已测b2b头。通知/P4各owner已核保全后关闭重复PR22/24，无评论、无删分支或重推。当前仅交付支继续元数据与公司适配，不在已合开发支继续改产品。
- 公司Core46项本地适配已冻结（20NO_CHANGE/11UPDATE/15CREATE），原587中576按OID保全、无删除；310base PASS72.703s/6配置PASS5.609s/OpenAPI5.359s/native35.375s，离线publisher同一digest文件/stdout核验PASS。Portal60项=22变/38no-op，463原文件与5客户端assets保全；首全量1122PASS/1FAIL/12skip原日志保留，修后72专项/最终tsc/build/native通过，正式同SHA全量待BEE。三个公司组件映射与实际候选正在交叉独审。
- Ego旧空间8已不存在，新同目标空间12点已有UAC按钮自动恢复GitLab身份，未请本人重登/清缓存。fresh API确认Core e81/Portal4e未漂移、can_push=true/maintainer40、两原push+MR hooks启用，未改触发器。BEE现成分支Core main next116/Portal build分支next91已核；类型k8s/环境sit均唯一。当前仍未写公司Core/Portal远端、触发其构建或DDL/HA/部署。
## 当前交付事实（覆盖上文历史时点，不覆盖原失败证据）
- 整体83%，5/6节点VERIFIED，SIT维护/DDL/部署/线上验收尚未执行。0026本人批准已实际读回，同范围不再请求。
- 公司Core实际efc7c2d2edec8031e7e80376ce42074f7aa9d688，BEE116/id1359103 SUCCESS、scan00/has_vulnerability=false/精确版本0项；完整manifest d7195d6aae5253909a990ae7e1ae59df1520ae2b2d058c3c281756db465d97ee。同次原程序34884770B、SHA c73849ad7dce24860c30c623a277f1de3e02162f37c0886cf051b2beffb9148d已下载且主控重算一致。
- Portal91/id1359113虽1123通过/12skip，最终scan00却有1项curl-auth-header，实际定位公司tools/test-three-brand-nginx.py:17；旧失败证据保留，不放行91。仅公司两测试安全修复，原断言/五品牌/负例完整保留、原生Nginx作者与独审通过，无ignore/删测试/弱化扫描。
- Portal实际修复提交14fe76fd5629af33e30275f85f13c69a913a90be（父046041...），tree e7b11e007c37d1f7fca7751585492559dae5e5e3；BEE92/id1359142 SUCCESS，1123通过/12skip，最新主控CLI亲核scan00/false/精确版本[]；完整manifest ac5ccfa63e76218fea11f7d24a278e10dc4eff7b140c903d9adefc11b21c4875。Core116/Fn11不因公司测试修复重复构建。
- canonical仍49d50dc已合主线，产品349c组件未改。只交付分支codex/tencent-dictionary-release-49d50dc有本状态修改。正在更新Portal最终来源映射、三组件真实构建回执与116/108新维护包，不操作其他聊天工作区或现场。

- 全三组件实际--release门禁已PASS1796映射，原公司Git树/父链/逐文件保全+3真实BEE回执及完整digest均核；原source-only候选字节还原不冒BUILT。固定完整构建来源归档governance/evidence/joint-three-component-built-source.json SHAe2b0db0ac42e9d6244d5bec1f204c321611536cd38a15cd27cf8f86201c935d9；deployment NOT_VERIFIED。
- 116/108新专属五文件本机维护包已生成且独审无阻断、主控独立解压两程序SHA一致；目前仅交飞书协调方GUI文件管理上传节点，目标/service/data/ops-core/files/.feishu-core116-ff8842404fb6，不解压/执行/迁移/续登/停服。先查不存在再创建，结果未知先读回不重试。其余写入归主控。
- fresh在途统计通知/gates/有效lease/占用locks均0；已有UNKNOWN1/QUEUED1不能称已关闭，二者均旧AF/HCO应用、lease=false，正只读分类协议字段；不清理、不造完成、不补发任务。模板原11列0行/hash empty已读，0026尚未执行。

- 维护前HIPPO只读节点已回交（16:05–16:18+08，非停旧后快照）：原HA/21ledger/无preset不变；通知/gates/有效租约/占用锁0，空锁总3保留。原UNKNOWN1/QUEUED1已确认为旧AF/HCO review/1.1-draft.1、livelease=false；两workspace的summary/task均无preparation_state，一条合同af-hco-review-v1、一条缺合同。全9workspace无prep key/DRAFT/新3tool/unclassified tool；全12executions仅旧AF8+平台验收4，无新3scope。保留旧状态，不清理/补任务。
- 模板旧11列只读聚合count0/uniqueID0/md5(empty)d41d8cd98f00b204e9800998ecf8427e，固定TimeZone Asia/Shanghai及DateStyle ISO,YMD。迁移后只比较旧列同语义聚合，不读模板正文。实际停旧后须重核即时门禁。
- 源与构建固定证据仅元数据提交c6b2aa8d59b2cb80180518127d8c26084ab412c4，Draft PR26已创建，源/边界/治理本地检查通过，CI run48743902321待终态；不涉及产品改动或新公司构建。GUI专属5文件上传仍由协调方单节点执行，主控未维护/DDL/HA写入。

- PR26 run48743902321治理及同源集成已PASS，前端job149842774461实际FAIL（无产品变更也不据此判flaky）；backend Agent只读取真实日志定位，主控未重跑CI、未停服务/DDL/部署。后端CI仍待终态。
- GUI上传确认现成界面无mkdir，主控已明确交同一协调方仅现成终端新目录创建节点：核当前9a Pod/hostname/父非symlink/目标不存在后umask077 mkdir700精确专属NAS目录，stat回读，再GUI五文件；未交程序执行/解压/迁移/HA或停旧。不因缺GUI按钮升级工单、不扩大目录/权限。

- CI唯一失败已定位到canonical三品牌本人提醒测试过早点击按钮；公司14fe已含等待enabled修复，BEE92结果不能直接证明旧canonical测试稳定。仅摘一行waitFor后21项定向PASS，完整测试文件逐字节等公司14fe blob f0f06e4fad74d0fbe79a263ceace440769df02d6。新canonical产品测试源已本机提交a5ebfe9a89a6dea0e47f14eda0c92436c4125714，尚未push；运行产品/目录SHA不变，不重打公司三包。sources Agent正按新source重绑全部映射/回执到joint/source-a5ebfe9，旧349c成功与原CI失败保留，待正式门禁后一次推PR26新头。
- NAS专属5件GUI已上传且远端完整SHA/checksums/gzip-t全部exit0，与本机逐件一致，主控已读原结果JSON；未解压/执行上传程序/DDL/HA/停旧。两旧9a Pod实际imageID现已由主控CLI逐个读回均等108完整manifest5506e8c77d3670036e97f595a5ec34762cd8b363ef6f666da519b3c089e55e1d，raw YAML/环境值未保存。

- 新a5eb源重绑已完成，主控正式全三--release再次PASS1796，常规candidate/治理/边界也PASS；唯一映射变更是上述测试现在与公司14fe exact，其他1795项不变。Core/Fn子树原样，Portal新6fa886d4bf3f0c3aedb5d91767029aeb6badf92e；新BUILT归档SHA0a4cda3df111fee6d66baae5f8f31dd123c3697c3a497612a8c2a38bee1503eb，日常source-only仍PENDING且实际字节还原。新证据后缀a5ebfe9，旧349c成功与原PR26失败均保留，不冒被覆盖。
- 现正独立窄审新来源重绑，随后一次推Draft26新头走必要CI；不盲重试旧失败job，不重建三个公司制品。目录/程序包已就绪，但CI与最终源门禁放行前不开始SIT维护。
