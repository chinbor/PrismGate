import { canonicalizePageKey, resolveIndexByPageKey } from './kernel.js';

export type CommandSource = 'host' | 'plugin';

export type CommandContribution = {
  id: string;
  title: string;
  category?: string;
  shortcut?: string;
  description?: string;
  keywords?: string[];
  pageKey?: string;
  panelId?: string;
  actionId?: string;
};

export type KernelCommandContribution = {
  id: string;
  title: string;
  section?: string;
  category?: string;
  description?: string;
  shortcut?: string;
  keywords?: string[];
  pageKey?: string;
};

export type PluginManifestLike = {
  id?: string;
  name?: string;
  pluginKind?: string;
  panel?: { label?: string } | unknown;
  contributes?: {
    commands?: CommandContribution[];
  };
};

export type PluginRecordLike = {
  id?: string;
  name?: string;
  enabled?: boolean;
  current?: PluginManifestLike;
  contributes?: {
    commands?: CommandContribution[];
  };
};

export type CommandHostActions = {
  navigate: (pageKey: string) => void;
  openDiagnostics: () => void;
  openAccessKeys: () => void;
  refreshAllQuotas: () => void | Promise<void>;
  dispatchPluginCommand: (
    pluginId: string,
    command: CommandContribution,
  ) => void | Promise<void>;
  isPageEnabled?: (pageKey: string) => boolean;
};

export type RegisteredCommand = {
  id: string;
  title: string;
  category: string;
  description?: string;
  keywords: string[];
  shortcut?: string;
  source: CommandSource;
  pluginId?: string;
  pluginName?: string;
  pageKey?: string;
  run: () => void | Promise<void>;
};

export type CommandSearchHit = RegisteredCommand & { score: number };

export type CommandGroup = {
  category: string;
  items: RegisteredCommand[];
};

export type PluginCommandExecutorDeps = {
  navigateToPageKey: (pageKey: string) => void;
  isPageEnabled?: (pageKey: string) => boolean;
  openPluginDetail: (pluginId: string) => void;
  openPanel?: (panelId: string, pluginId: string) => boolean;
  invokePanelAction: (args: {
    pluginId: string;
    actionId: string;
    payload?: Record<string, any>;
  }) => Promise<any>;
  onPanelSchema?: (pluginId: string, panelId: string | undefined, res: any) => void;
  showToast: (message: string) => void;
};

const HOST_CATEGORY_ORDER = ['工作区', '管理', '系统', '扩展'];

const PINYIN_GROUPS: Record<string, string> = {
  a: '阿啊锕嗄腌吖',
  b: '八巴把爸罢霸坝芭疤跋靶扒叭白百摆败拜柏斑班搬板版办半伴扮绊邦帮绑榜膀傍棒包胞苞褒雹薄宝饱保堡报抱暴豹爆杯悲碑北辈背贝备倍被奔本笨崩绷甭泵蹦逼鼻比彼笔鄙币必毕闭辟弊碧蔽壁避臂边编鞭扁便变遍辨辩标彪表别宾滨彬斌濒冰兵丙柄饼并病拨波玻剥播脖驳博搏膊卜补捕不布步怖部簿',
  c: '擦猜才材财裁采彩睬踩菜蔡参餐残蚕惭惨灿仓苍舱藏操糙曹槽草册侧测策层叉插查茶察差拆柴掺缠蝉产铲阐颤昌猖长肠尝偿常厂场敞畅倡唱抄超朝潮吵炒车扯彻撤尘臣沉陈衬称趁撑成呈承诚城乘惩程澄橙吃池驰迟持匙尺齿耻斥赤翅充冲虫崇宠抽仇绸愁筹酬丑瞅臭出初除厨础储楚处触川穿传船喘串疮窗床闯创吹炊垂锤春纯唇淳醇戳绰疵词慈辞磁雌此次刺从匆葱聪丛凑粗促醋簇窜催摧脆翠村存寸搓挫措错',
  d: '搭达答打大呆歹傣代带待怠袋逮戴丹单担耽胆旦但诞弹淡蛋氮当挡党荡档刀导岛倒蹈到盗道稻得德的灯登等邓凳瞪低堤滴迪敌笛嫡底抵地弟帝递第缔颠典点电店垫淀殿刁叼雕吊钓调掉爹跌叠蝶丁叮盯钉顶订定丢东冬董懂动冻栋洞都斗抖陡豆逗督毒读独堵赌杜肚度渡端短段断锻堆队对吨敦顿盾多夺朵躲惰',
  e: '额俄鹅蛾娥厄扼恶饿鄂愕遏噩恩儿而尔耳饵洱二贰',
  f: '发乏伐罚阀法帆番翻凡烦繁反返犯泛饭范贩方坊芳防妨房仿访纺放飞非啡菲肥匪诽吠废沸肺费分吩纷芬坟粉份奋愤粪丰风封疯峰锋蜂冯逢缝讽凤奉佛否夫肤孵敷弗伏扶服浮符幅福辐抚府斧俯辅腐父付妇负附咐阜复副赋傅富腹覆',
  g: '嘎该改钙盖溉概干甘杆肝赶敢感刚岗纲缸钢港杠高搞稿告戈哥胳鸽割歌阁革格葛隔个各给根跟更耕工弓公功攻供宫恭躬巩拱共贡勾沟钩狗构购够估咕姑孤菇辜古谷股骨鼓固故顾瓜刮挂乖拐怪关观官冠馆管贯惯灌罐光广逛归龟规硅瑰轨鬼柜贵桂滚棍锅国果裹过',
  h: '哈孩海害含函寒韩罕喊汉汗旱杭航毫豪好号浩耗呵喝禾合何和河核荷盒贺赫褐鹤黑嘿痕很狠恨哼恒横衡轰哄红宏洪虹鸿侯喉猴吼后厚候乎呼忽狐胡壶湖葫糊蝴虎互户护花华哗滑化划画话怀淮坏欢还环缓幻唤换患焕荒慌皇黄煌晃谎灰挥辉回毁悔汇会绘惠慧昏婚浑魂混活火伙或货获祸惑霍',
  j: '讥击饥圾机肌鸡迹积基绩激及吉级即急疾集籍几己挤脊计记纪技忌际剂季既济继寄加夹佳家嘉甲贾钾价驾架假嫁稼歼坚间肩艰兼监减剪检简碱见件建剑荐贱健舰渐践鉴键箭江姜将浆僵疆讲奖桨蒋匠降交郊娇浇骄胶焦礁角狡绞饺矫脚搅缴叫轿较教阶皆接揭街节劫杰洁结捷截竭姐解介戒届界借巾今斤金津筋仅紧锦尽劲近进晋浸禁京经茎惊晶睛精井颈景警净径竞竟敬境静镜纠究揪九久酒旧救就舅居拘狙局菊橘咀举矩句巨拒具俱剧惧据距聚捐卷倦绢决绝觉掘嚼军君均菌俊峻',
  k: '咖卡开凯慨刊堪勘坎砍看康慷糠抗炕考烤靠科棵颗壳咳可渴克刻客课肯垦恳坑空孔恐控口扣寇枯哭苦库裤酷夸垮挎跨块快宽款匡筐狂况矿框亏葵魁傀愧溃昆捆困扩括阔廓',
  l: '垃拉啦喇腊蜡辣来莱赖兰拦栏蓝篮览懒烂滥郎狼廊朗浪捞劳牢老姥涝乐勒雷镭垒蕾儡肋泪类累冷愣厘梨狸离莉犁璃黎篱礼李里哩理鲤力历厉立丽利励例隶栗粒俩连帘怜莲联廉镰脸练炼恋链良凉梁粮两亮谅辆量辽疗聊僚寥廖料列劣烈猎裂邻林临淋伶灵玲凌铃陵羚零龄领岭令溜刘流留琉硫瘤柳六龙聋笼隆垄拢楼漏露卢芦炉颅卤虏掳鲁陆录鹿绿碌路驴吕侣旅铝屡缕履律虑率滤卵乱掠略伦沦轮论罗萝锣箩骡螺裸洛络骆落',
  m: '妈麻马玛码蚂骂吗嘛埋买迈麦卖脉蛮馒瞒满曼慢漫忙芒盲茫猫毛矛茅锚卯铆茂冒贸帽貌么没枚玫眉梅媒煤酶霉每美镁妹昧媚门闷们萌盟猛蒙锰孟梦弥迷谜米眯泌秘密蜜眠绵棉免勉娩冕缅面苗描瞄秒妙庙灭蔑民皿敏名明鸣铭命摸模膜摩磨魔抹末沫陌莫漠墨默谋某母亩牡姆木目牧墓幕慕暮',
  n: '拿哪那纳娜钠乃奶奈耐男南难囊挠脑恼闹呢嫩能尼泥你拟逆年念娘酿鸟尿捏您宁凝牛扭纽农浓弄奴努怒女暖虐疟挪诺',
  o: '哦噢欧殴鸥呕偶藕',
  p: '趴啪爬帕怕拍排牌派攀盘判叛盼乓旁胖抛炮跑泡胚陪培赔佩配喷盆朋棚蓬膨捧碰批披劈皮疲脾匹屁譬片偏篇骗漂飘瓢票撇拼贫频品聘乒平评凭瓶萍坡泼颇婆迫破剖扑铺仆葡朴圃埔浦普谱瀑',
  q: '七妻戚欺漆齐其奇歧骑棋旗企岂启起气弃汽契砌器恰洽千迁牵铅谦签前钱钳潜浅遣欠歉枪腔强墙抢悄敲锹乔侨桥瞧巧切茄且窃亲侵芹琴禽勤青氢轻倾清情晴顷请庆穷丘邱秋求球区曲驱屈躯趋渠取娶去趣圈全权泉拳犬劝券缺却雀确鹊裙群',
  r: '然燃染嚷壤让饶扰绕惹热人仁忍刃认任纫扔仍日绒荣容溶熔融柔揉肉如儒乳辱入软锐瑞润若弱',
  s: '撒洒萨塞赛三伞散桑嗓丧扫嫂色森杀沙纱刹砂傻啥晒山删衫珊闪陕扇善伤商赏上尚梢烧稍少绍哨奢舌蛇舍设社射涉摄申伸身深神沈审婶肾甚渗慎升生声牲胜绳省圣盛剩尸失师诗施狮湿十石时识实拾蚀食史使始驶士氏世市示式事侍势视试饰室是适逝释收手守首寿受兽售授瘦书抒叔枢殊疏舒输蔬熟暑署属鼠薯术束述树竖数刷耍衰摔甩帅栓双霜爽谁水税睡顺说烁朔硕司丝私思斯撕死四寺似饲肆松宋送诵颂搜艘苏俗诉肃素速宿塑酸蒜算虽随髓岁孙损笋缩所索锁',
  t: '他它她塌塔踏胎台抬太态泰贪摊滩坛谈痰坦毯叹炭探碳汤唐堂塘膛糖倘躺烫趟涛掏滔逃桃陶淘萄讨套特疼腾梯踢提题蹄体替天添田甜填挑条跳贴铁厅听廷亭庭停挺通同桐铜童统桶筒痛偷头投透凸秃突图徒途涂屠土吐兔团推腿退吞屯托拖脱驼妥拓唾',
  w: '挖哇蛙娃瓦歪外弯湾丸完玩顽挽晚婉惋碗万汪亡王网往妄忘旺望危威微为围违唯惟维伟伪尾纬委萎卫未位味畏胃喂慰魏温文纹闻蚊吻稳问翁窝我沃卧握乌污巫屋无吴吾芜梧五午伍武舞勿务物误悟雾',
  x: '夕西吸希析息牺悉惜稀溪锡熙嘻膝习席袭媳洗喜戏系细隙虾瞎峡狭辖霞下吓夏厦仙先纤掀鲜闲弦贤咸衔嫌显险县现线限宪陷馅羡献腺乡相香箱详祥翔享响想向巷项象像橡削消萧硝销小晓孝效校笑些歇协邪斜谐携鞋写泄泻卸屑械谢心辛欣新信兴星腥刑行形型醒杏姓幸性凶兄匈胸雄熊休修羞朽秀绣袖须虚需徐许序叙绪续絮蓄宣玄悬旋选癣绚靴穴学雪血寻巡询循训讯迅',
  y: '压呀鸦鸭牙芽崖哑雅亚咽烟淹延严言岩炎沿研盐颜掩眼演厌宴艳验焰雁燕央扬羊阳杨洋仰养氧痒样漾夭妖腰邀摇遥咬药要耀爷也冶野业叶页夜液一伊衣医依仪夷宜姨移遗疑乙已以矣蚁倚椅义亿忆艺议亦异役译易疫益谊意溢毅翼因阴音姻吟银引饮隐印应英婴鹰迎盈营蝇赢影映硬哟拥佣庸永咏泳勇涌用优忧幽悠尤由犹邮油游友有又右幼诱于予余鱼娱渔愉愚与宇屿羽雨语玉吁育郁狱浴预域欲喻寓御裕遇愈豫冤元员园原圆援缘源远怨院愿曰约月岳钥悦阅跃越云匀允孕运晕韵蕴',
  z: '匝杂砸灾栽宰载再在咱攒暂赞赃脏葬遭糟早枣澡灶皂造噪燥躁则择泽责贼怎曾增赠扎渣轧闸眨炸榨摘宅窄债寨沾粘斩展盏崭占战站张章彰樟涨掌丈仗帐胀账障招找召兆赵照罩遮折哲者这浙针侦珍真诊枕阵振镇震争征挣睁蒸整正证郑政症之支汁芝枝知织肢脂蜘执直侄值职植殖止只旨址纸指趾至志制帜治质致智置中忠终钟肿种众重州舟周洲轴宙皱骤朱株珠诸猪蛛竹烛逐主煮嘱住助注驻柱祝著筑抓爪专砖转赚庄桩装壮状撞追准捉桌卓灼浊酌啄着仔兹资姿滋籽子紫字自宗棕踪总纵走奏租足族阻组祖钻嘴最罪醉尊遵昨左作坐座做',
};

const PINYIN_INITIALS: Record<string, string> = (() => {
  const map: Record<string, string> = {};
  for (const [letter, chars] of Object.entries(PINYIN_GROUPS)) {
    for (const ch of chars) {
      if (!map[ch]) map[ch] = letter;
    }
  }
  return map;
})();

export function pinyinInitials(text: string): string {
  let out = '';
  for (const ch of String(text || '')) {
    if (/[a-z0-9]/i.test(ch)) {
      out += ch.toLowerCase();
      continue;
    }
    const initial = PINYIN_INITIALS[ch];
    if (initial) out += initial;
  }
  return out;
}

function normalizeQuery(query: string): string {
  return String(query || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '');
}

function includesLoose(haystack: string, needle: string): boolean {
  return Boolean(needle) && haystack.toLowerCase().includes(needle);
}

function subsequenceScore(haystack: string, needle: string): number {
  if (!needle) return 0;
  let i = 0;
  for (const ch of haystack) {
    if (ch === needle[i]) i += 1;
    if (i >= needle.length) return 12;
  }
  return 0;
}

export function extractCommandMessage(res: any): string {
  if (typeof res === 'string') return res.trim();
  if (!res || typeof res !== 'object') return '';
  for (const key of ['message', 'msg', 'notice', 'text', 'summary']) {
    if (typeof res[key] === 'string' && res[key].trim()) return res[key].trim();
  }
  return '';
}

export async function executePluginCommand(
  pluginId: string,
  command: CommandContribution,
  deps: PluginCommandExecutorDeps,
): Promise<{ ok: boolean; mode: 'page' | 'panelAction' | 'panel' | 'detail'; message?: string; error?: string }> {
  const title = String(command?.title || command?.id || pluginId);

  if (command.pageKey) {
    const canonical = canonicalizePageKey(command.pageKey);
    if (resolveIndexByPageKey(canonical) < 0) {
      const error = `无法执行「${title}」：目标页面「${command.pageKey}」不存在`;
      deps.showToast(error);
      return { ok: false, mode: 'page', error };
    }
    if (deps.isPageEnabled && !deps.isPageEnabled(canonical)) {
      const error = `无法执行「${title}」：目标页面已停用`;
      deps.showToast(error);
      return { ok: false, mode: 'page', error };
    }
    deps.navigateToPageKey(canonical);
    return { ok: true, mode: 'page' };
  }

  if (command.actionId) {
    try {
      const res = await deps.invokePanelAction({
        pluginId,
        actionId: command.actionId,
        payload: {},
      });
      deps.onPanelSchema?.(pluginId, command.panelId, res);
      if (command.panelId) {
        deps.openPanel?.(command.panelId, pluginId);
      }
      const message = extractCommandMessage(res) || `已执行「${title}」`;
      deps.showToast(message);
      return { ok: true, mode: 'panelAction', message };
    } catch (err: any) {
      const reason = err instanceof Error && err.message ? err.message : String(err || '未知错误');
      const error = `执行「${title}」失败：${reason}`;
      deps.showToast(error);
      return { ok: false, mode: 'panelAction', error };
    }
  }

  if (command.panelId) {
    const opened = deps.openPanel ? deps.openPanel(command.panelId, pluginId) : false;
    if (!opened) {
      const error = `无法打开面板「${command.panelId}」：面板未注册或已停用`;
      deps.showToast(error);
      return { ok: false, mode: 'panel', error };
    }
    return { ok: true, mode: 'panel' };
  }

  deps.openPluginDetail(pluginId);
  return { ok: true, mode: 'detail' };
}

export function scoreCommand(command: RegisteredCommand, query: string): number {
  const q = normalizeQuery(query);
  if (!q) return 1;
  const title = command.title.toLowerCase();
  const compactTitle = title.replace(/\s+/g, '');
  const id = command.id.toLowerCase();
  const category = command.category.toLowerCase();
  const description = String(command.description || '').toLowerCase();
  const pluginName = String(command.pluginName || '').toLowerCase();
  const keywords = command.keywords.map((item) => item.toLowerCase());
  const titlePinyin = pinyinInitials(command.title);
  const keywordPinyin = command.keywords.map((item) => pinyinInitials(item)).join('');

  if (compactTitle === q || title === q) return 120;
  if (compactTitle.startsWith(q) || title.startsWith(q)) return 100;
  if (titlePinyin === q) return 96;
  if (titlePinyin.startsWith(q)) return 90;
  if (keywords.some((item) => item === q || pinyinInitials(item) === q)) return 86;
  if (includesLoose(compactTitle, q) || includesLoose(title, q)) return 74;
  if (titlePinyin.includes(q)) return 68;
  if (keywords.some((item) => item.includes(q) || pinyinInitials(item).includes(q))) return 60;
  if (description && (description.includes(q) || pinyinInitials(description).includes(q))) return 52;
  if (id.includes(q) || category.includes(q) || pluginName.includes(q)) return 48;
  if (keywordPinyin.includes(q)) return 42;
  return Math.max(subsequenceScore(compactTitle, q), subsequenceScore(titlePinyin, q));
}

export function searchCommands(commands: RegisteredCommand[], query: string): CommandSearchHit[] {
  const q = normalizeQuery(query);
  const hits = commands
    .map((command) => ({ ...command, score: scoreCommand(command, q) }))
    .filter((item) => item.score > 0);
  hits.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const categoryDelta = categoryRank(a.category) - categoryRank(b.category);
    if (categoryDelta !== 0) return categoryDelta;
    if (a.source !== b.source) return a.source === 'host' ? -1 : 1;
    return a.title.localeCompare(b.title, 'zh');
  });
  return hits;
}

function categoryRank(category: string): number {
  const idx = HOST_CATEGORY_ORDER.indexOf(category);
  return idx >= 0 ? idx : HOST_CATEGORY_ORDER.length;
}

export function groupCommands(commands: RegisteredCommand[]): CommandGroup[] {
  const groups = new Map<string, RegisteredCommand[]>();
  for (const command of commands) {
    const category = command.category || (command.source === 'plugin' ? '扩展' : '系统');
    const list = groups.get(category) || [];
    list.push(command);
    groups.set(category, list);
  }
  return [...groups.entries()]
    .sort((a, b) => categoryRank(a[0]) - categoryRank(b[0]) || a[0].localeCompare(b[0], 'zh'))
    .map(([category, items]) => ({ category, items }));
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map((item) => String(item || '').trim()).filter(Boolean);
}

function readCommands(manifest?: PluginManifestLike | null): CommandContribution[] {
  const raw = manifest?.contributes?.commands;
  if (!Array.isArray(raw)) return [];
  return raw.filter((item) => item && typeof item.id === 'string' && typeof item.title === 'string');
}

export function collectEnabledPluginManifests(input: {
  products?: PluginManifestLike[];
  installed?: PluginRecordLike[];
}): Array<PluginManifestLike & { id: string; name: string }> {
  const installed = Array.isArray(input.installed) ? input.installed : [];
  const products = Array.isArray(input.products) ? input.products : [];
  const disabled = new Set<string>();
  for (const rec of installed) {
    const id = String(rec?.current?.id || rec?.id || '').trim();
    if (id && rec.enabled === false) disabled.add(id);
  }

  const collected: Array<PluginManifestLike & { id: string; name: string }> = [];
  const seen = new Set<string>();
  const push = (manifest?: PluginManifestLike | null, enabled = true) => {
    const id = String(manifest?.id || '').trim();
    if (!id || !enabled || disabled.has(id) || seen.has(id)) return;
    seen.add(id);
    collected.push({
      ...manifest,
      id,
      name: String(manifest?.name || id),
    });
  };

  for (const rec of installed) {
    if (rec?.enabled === false) continue;
    push(rec.current || rec, true);
  }
  for (const product of products) {
    push(product, true);
  }
  return collected;
}

export function collectPluginCommands(
  plugins: Array<PluginManifestLike & { id: string; name?: string }>,
  actions: CommandHostActions,
): RegisteredCommand[] {
  const commands: RegisteredCommand[] = [];
  const seen = new Set<string>();
  for (const plugin of plugins) {
    const pluginId = String(plugin.id || '').trim();
    if (!pluginId) continue;
    const pluginName = String(plugin.name || pluginId);
    for (const item of readCommands(plugin)) {
      const localId = String(item.id || '').trim();
      const title = String(item.title || '').trim();
      if (!localId || !title) continue;
      const id = pluginId + ':' + localId;
      if (seen.has(id)) continue;
      seen.add(id);
      const pageKey = item.pageKey ? canonicalizePageKey(item.pageKey) : undefined;
      const description = typeof item.description === 'string' && item.description.trim()
        ? item.description.trim()
        : undefined;
      commands.push({
        id,
        title,
        category: String(item.category || pluginName || '扩展'),
        ...(description ? { description } : {}),
        keywords: [...asStringArray(item.keywords), pluginName, pluginId, localId],
        shortcut: item.shortcut,
        source: 'plugin',
        pluginId,
        pluginName,
        pageKey,
        run: () => actions.dispatchPluginCommand(pluginId, item),
      });
    }
  }
  return commands;
}

type HostCommandDef = {
  id: string;
  title: string;
  category: string;
  description?: string;
  keywords: string[];
  shortcut?: string;
  pageKey?: string;
  navTarget?: boolean;
  run: (actions: CommandHostActions) => void | Promise<void>;
};

export const HOST_COMMAND_DEFS: readonly HostCommandDef[] = [
  {
    id: 'host.nav.overview',
    title: '概览',
    category: '工作区',
    keywords: ['工作台概览', '跳转概览', '首页', 'overview', 'gl', 'tzgl', 'gailan'],
    pageKey: 'overview',
    navTarget: true,
    run: (actions) => actions.navigate('overview'),
  },
  {
    id: 'host.nav.plugins',
    title: '插件管理',
    category: '工作区',
    keywords: ['插件', '插件中心', 'plugins', 'cj', 'cjgl', 'chajian'],
    pageKey: 'plugins',
    navTarget: true,
    run: (actions) => actions.navigate('plugins'),
  },
  {
    id: 'host.nav.playground',
    title: '演练场',
    category: '工作区',
    keywords: ['演练', '调试', '多模态演练场', 'playground', 'ylc', 'yanlianchang'],
    pageKey: 'playground',
    navTarget: true,
    run: (actions) => actions.navigate('playground'),
  },
  {
    id: 'host.nav.routes',
    title: '路由策略',
    category: '工作区',
    keywords: ['路由', 'routes', 'route', 'ly', 'lycl', 'luyou'],
    pageKey: 'route',
    navTarget: true,
    run: (actions) => actions.navigate('route'),
  },
  {
    id: 'host.nav.tasks',
    title: '任务与作品',
    category: '工作区',
    keywords: ['任务', '作品', 'tasks', 'rw', 'renwu'],
    pageKey: 'tasks',
    navTarget: true,
    run: (actions) => actions.navigate('tasks'),
  },
  {
    id: 'host.nav.usage',
    title: '用量统计',
    category: '管理',
    keywords: ['用量', '统计', '消费', '报表', 'usage', 'stats', 'yl', 'yltj', 'yongliang'],
    pageKey: 'usage',
    navTarget: true,
    run: (actions) => actions.navigate('usage'),
  },
  {
    id: 'host.keys',
    title: 'API 接入',
    category: '管理',
    keywords: ['子密钥', '管理子密钥', '密钥', '接入', 'keys', 'access', 'glzmy', 'miyao'],
    pageKey: 'keys',
    navTarget: true,
    run: (actions) => actions.openAccessKeys(),
  },
  {
    id: 'host.nav.mcp',
    title: 'MCP & Skills',
    category: '管理',
    keywords: ['mcp', 'skill', 'skills', '技能', 'agent', 'claude', 'codex', '协议', '服务', '工具'],
    pageKey: 'mcp',
    navTarget: true,
    run: (actions) => actions.navigate('mcp'),
  },
  {
    id: 'host.nav.settings',
    title: '系统设置',
    category: '管理',
    keywords: ['设置', 'settings', 'xtsz', 'shezhi'],
    pageKey: 'settings',
    navTarget: true,
    run: (actions) => actions.navigate('settings'),
  },
  {
    id: 'host.diag',
    title: '系统诊断',
    category: '系统',
    keywords: ['诊断', '日志', 'diagnostics', 'xtzd', 'zhenduan'],
    pageKey: 'settings',
    run: (actions) => actions.openDiagnostics(),
  },
  {
    id: 'host.refreshQuotas',
    title: '刷新全部账号额度',
    category: '系统',
    keywords: ['刷新', '额度', '配额', '强制刷新', 'quota', 'sxqbzhed', 'edu'],
    run: (actions) => actions.refreshAllQuotas(),
  },
];

export function listHostCommands(actions: CommandHostActions): RegisteredCommand[] {
  return HOST_COMMAND_DEFS.filter((item) => {
    if (!item.pageKey || !actions.isPageEnabled) return true;
    return actions.isPageEnabled(item.pageKey);
  }).map((item) => ({
    id: item.id,
    title: item.title,
    category: item.category,
    ...(item.description ? { description: item.description } : {}),
    keywords: item.keywords,
    shortcut: item.shortcut,
    source: 'host' as const,
    pageKey: item.pageKey,
    run: () => item.run(actions),
  }));
}

export function collectKernelCommands(
  kernelCommands: KernelCommandContribution[] | undefined,
  actions: CommandHostActions,
  existingIds: Set<string>,
  coveredNavPageKeys: Set<string>,
): RegisteredCommand[] {
  if (!Array.isArray(kernelCommands) || kernelCommands.length === 0) return [];
  const out: RegisteredCommand[] = [];
  for (const item of kernelCommands) {
    const id = String(item?.id || '').trim();
    const title = String(item?.title || '').trim();
    if (!id || !title || existingIds.has(id)) continue;
    const pageKey = item.pageKey ? canonicalizePageKey(item.pageKey) : undefined;
    if (pageKey) {
      if (actions.isPageEnabled && !actions.isPageEnabled(pageKey)) continue;
      if (coveredNavPageKeys.has(pageKey)) continue;
      coveredNavPageKeys.add(pageKey);
    }
    existingIds.add(id);
    const description =
      typeof item.description === 'string' && item.description.trim() ? item.description.trim() : undefined;
    out.push({
      id,
      title,
      category: String(item.category || item.section || '系统'),
      ...(description ? { description } : {}),
      keywords: [...asStringArray(item.keywords), id, ...(pageKey ? [pageKey] : [])],
      shortcut: item.shortcut,
      source: 'host',
      pageKey,
      run: () => {
        if (pageKey) actions.navigate(pageKey);
      },
    });
  }
  return out;
}

export function buildCommandRegistry(input: {
  actions: CommandHostActions;
  products?: PluginManifestLike[];
  installed?: PluginRecordLike[];
  kernelCommands?: KernelCommandContribution[];
}): RegisteredCommand[] {
  const host = listHostCommands(input.actions);
  const seenIds = new Set(host.map((item) => item.id));
  const coveredNavPageKeys = new Set(
    HOST_COMMAND_DEFS.filter((def) => def.navTarget && def.pageKey && seenIds.has(def.id)).map((def) =>
      canonicalizePageKey(def.pageKey!),
    ),
  );
  const kernelExtras = collectKernelCommands(
    input.kernelCommands,
    input.actions,
    seenIds,
    coveredNavPageKeys,
  );
  const plugins = collectEnabledPluginManifests({
    products: input.products,
    installed: input.installed,
  });
  const pluginCommands = collectPluginCommands(plugins, input.actions);
  const merged = [...host, ...kernelExtras];
  for (const command of pluginCommands) {
    if (seenIds.has(command.id)) continue;
    seenIds.add(command.id);
    merged.push(command);
  }
  return merged;
}

export function detectShortcutLabel(): string {
  try {
    const platform = String(navigator?.platform || navigator?.userAgent || '');
    if (/mac|iphone|ipad/i.test(platform)) return '⌘K';
  } catch {
    // 非浏览器环境回落到 Ctrl+K
  }
  return 'Ctrl+K';
}
