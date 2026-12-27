const english = LANG === "zh" ? null : new Intl.DisplayNames(LOCALE, { type: "currency" });
// 代码|中文名|国家或地区（搜索用）。只列常见流通货币，汇率数据里没有的不显示。
const CURRENCIES = `CNY|人民币|中国
USD|美元|美国
EUR|欧元|欧盟 欧元区 德国 法国 意大利 西班牙 荷兰
JPY|日元|日本
HKD|港币|中国香港
GBP|英镑|英国
KRW|韩元|韩国
TWD|新台币|中国台湾
MOP|澳门元|中国澳门
SGD|新加坡元|新加坡
AUD|澳元|澳大利亚
CAD|加元|加拿大
CHF|瑞士法郎|瑞士
NZD|新西兰元|新西兰
THB|泰铢|泰国
MYR|马来西亚林吉特|马来西亚
VND|越南盾|越南
IDR|印尼盾|印度尼西亚
PHP|菲律宾比索|菲律宾
INR|印度卢比|印度
RUB|俄罗斯卢布|俄罗斯
AED|阿联酋迪拉姆|阿联酋 迪拜
SAR|沙特里亚尔|沙特阿拉伯
TRY|土耳其里拉|土耳其
BRL|巴西雷亚尔|巴西
MXN|墨西哥比索|墨西哥
ZAR|南非兰特|南非
SEK|瑞典克朗|瑞典
NOK|挪威克朗|挪威
DKK|丹麦克朗|丹麦
PLN|波兰兹罗提|波兰
CZK|捷克克朗|捷克
HUF|匈牙利福林|匈牙利
RON|罗马尼亚列伊|罗马尼亚
BGN|保加利亚列弗|保加利亚
ISK|冰岛克朗|冰岛
UAH|乌克兰格里夫纳|乌克兰
BYN|白俄罗斯卢布|白俄罗斯
RSD|塞尔维亚第纳尔|塞尔维亚
GEL|格鲁吉亚拉里|格鲁吉亚
AMD|亚美尼亚德拉姆|亚美尼亚
AZN|阿塞拜疆马纳特|阿塞拜疆
KZT|哈萨克斯坦坚戈|哈萨克斯坦
UZS|乌兹别克斯坦苏姆|乌兹别克斯坦
KGS|吉尔吉斯斯坦索姆|吉尔吉斯斯坦
TJS|塔吉克斯坦索莫尼|塔吉克斯坦
MNT|蒙古图格里克|蒙古
ILS|以色列新谢克尔|以色列
QAR|卡塔尔里亚尔|卡塔尔
KWD|科威特第纳尔|科威特
BHD|巴林第纳尔|巴林
OMR|阿曼里亚尔|阿曼
JOD|约旦第纳尔|约旦
IQD|伊拉克第纳尔|伊拉克
IRR|伊朗里亚尔|伊朗
LBP|黎巴嫩镑|黎巴嫩
EGP|埃及镑|埃及
MAD|摩洛哥迪拉姆|摩洛哥
TND|突尼斯第纳尔|突尼斯
DZD|阿尔及利亚第纳尔|阿尔及利亚
NGN|尼日利亚奈拉|尼日利亚
KES|肯尼亚先令|肯尼亚
TZS|坦桑尼亚先令|坦桑尼亚
UGX|乌干达先令|乌干达
ETB|埃塞俄比亚比尔|埃塞俄比亚
GHS|加纳塞地|加纳
XOF|西非法郎|塞内加尔 科特迪瓦 马里
XAF|中非法郎|喀麦隆 加蓬 乍得
ZMW|赞比亚克瓦查|赞比亚
MUR|毛里求斯卢比|毛里求斯
PKR|巴基斯坦卢比|巴基斯坦
BDT|孟加拉塔卡|孟加拉国
LKR|斯里兰卡卢比|斯里兰卡
NPR|尼泊尔卢比|尼泊尔
MVR|马尔代夫拉菲亚|马尔代夫
MMK|缅甸元|缅甸
KHR|柬埔寨瑞尔|柬埔寨
LAK|老挝基普|老挝
BND|文莱元|文莱
FJD|斐济元|斐济
PGK|巴布亚新几内亚基那|巴布亚新几内亚
ARS|阿根廷比索|阿根廷
CLP|智利比索|智利
COP|哥伦比亚比索|哥伦比亚
PEN|秘鲁索尔|秘鲁
UYU|乌拉圭比索|乌拉圭
BOB|玻利维亚诺|玻利维亚
PYG|巴拉圭瓜拉尼|巴拉圭
VES|委内瑞拉玻利瓦尔|委内瑞拉
CRC|哥斯达黎加科朗|哥斯达黎加
DOP|多米尼加比索|多米尼加
GTQ|危地马拉格查尔|危地马拉
PAB|巴拿马巴波亚|巴拿马
JMD|牙买加元|牙买加
CUP|古巴比索|古巴`
  .split("\n")
  .map((line) => {
    const [code, name, places] = line.split("|");
    if (LANG === "zh") return { code, name, places };
    return { code, name: english.of(code), places: places.split(" ").map((p) => tr(p)).join(", ") };
  });
if (typeof module !== "undefined") module.exports = { CURRENCIES };
