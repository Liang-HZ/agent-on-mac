# Qt/QML 应用：把「AX 里叫什么名字」从二进制里静态挖出来

`STACKS.md` 的实测结论里，qt 栈那两行写的是「AX 只到控件；列表内容要靠事件记录 +
坐标」。这一份补上它缺的那半句：**Qt 应用的 AX 名字不是随机的，多数是编译进二进制的**，
可以在**不启动应用**的前提下把全表挖出来，AX 探测从「打开窗口一层层翻」变成「查表」。

样本是剪映专业版 macOS 11.3.0（`/Applications/VideoFusion-macOS.app`，Qt 6，
`libVECreator.dylib` 718 MB）。方法本身不含任何应用名，对别的 Qt/QML 应用同样适用。
本机实测挖出 **1011 个 AX 可达名字**，覆盖 41 个面板；拿真机 AX 树上抓到过的 20 个名字
回测，20 个全部在表里。

---

## 一、Qt Quick 的 AX 名字从哪来

macOS 上一个 QQuickItem 的 `AXTitle`，来源只有一个：QML 里的 `Accessible.name`。
Qt Widgets 走 `QWidget::accessibleName()`。`objectName` **本身不进 AX**——只有当有人
写了 `Accessible.name: objectName` 才进。这一条是所有后续推理的前提。

于是问题变成：**怎么在不运行应用的情况下读到 QML 源码**。

## 二、把 QML 源码从 Mach-O 里还原出来

Qt 的 `rcc` 把 `.qml` 打进 QRC 资源，链接进 dylib 的 `__TEXT`。还原分两种情形：

**情形 A：有具名注册函数。** rcc 带 `-name X` 时会生成 `qInitResources_X()`，符号表里
就能看到。函数头是 ADRP/ADD 三连，依次算出 tree / name / data 三个指针，`MOV w0,#N`
给出 QRC 格式版本（v1 节点 14 字节，v2/v3 22 字节）。`__TEXT` 的 `vmaddr == fileoff`，
所以指针可以直接当文件偏移用。

```
nm -a libVECreator.dylib | grep qInitResources_
```

**情形 B：没有具名注册函数。** rcc 不带 `-name` 时，静态初始化器直接调
`qRegisterResourceData(version, tree, name, data)`，符号表里**一个 qInitResources 都没有**。
本机实测：`libFusionUI.dylib`（LV*/QUI* 基础控件库）就是这种，按符号找一条都找不到，
而它恰恰是全 app 控件的基类所在。做法是扫全 `__TEXT` 找 BL 到该函数的 stub，往前回放
64 条指令还原 x1/x2/x3 和 w0：

```
otool -Iv libFusionUI.dylib | grep qRegisterResourceData    # 拿 stub 地址
```

两种情形都实现在 `agentcut/capcut_driver/qrc_dump.py`。本机产出：
libVECreator 64 个 QRC / 5524 个文件（2090 个 .qml），libFusionUI 4 个 QRC / 212 个文件
（134 个 .qml，全部是基类控件）。**漏掉情形 B 会漏掉整个基础控件库**，这是本轮最贵的教训。

顺带：还原出来的不只有 QML，还有 `qmldir`、内嵌 json、svg 图标——图标文件名往往就是
功能名，找不到名字的按钮可以拿它当线索。

## 三、四条命名通路（按可用程度排序）

### 1. 字面量 —— 可精确匹配

```qml
Accessible.name: "ExportOkBtn"
Text { Accessible.description: parent.Accessible.name }
```

注意那个子 `Text`：Qt 会把它也变成一个 AX 节点，于是**同一个名字在 AX 树里出现两次**，
role 不同（父是 AXButton/AXGroup，子是 AXStaticText）。按名字选元素时必须再按 role 挑，
否则点到那个静态文本上，什么也不会发生。本机 1011 个名字共 2352 处出现，平均 2.3 处。

### 2. `"automation" + QML id` —— 可精确匹配，量最大

```qml
Accessible.name: VEQmlHelper.GetAutomationIDName(this)   // 业务库
Accessible.name: { return LVUtils.getAccessibleName(this); }   // 基础控件库
```

两个函数体一样（反汇编核对过，见下）：

```
GetIDName(o)           = qmlContext(o)->nameForObject(o)，o 或 context 为空时 "UnknowID"
GetAutomationIDName(o) = "automation" + GetIDName(o)
```

`nameForObject` 返回的是**实例化处写的 QML `id:`**。关键在于这一句写在
`LVButton` / `LVCheckBox` / `LVSwitchButton` / `LVRadioButton` / `LVGradientButton` 这些
**基类组件**里 —— 于是全 app 每一个这些类型的实例都自动带名，名字是它在使用处的 id。

所以静态提取**不能只看 `Accessible.name` 出现的那几十处**，必须做类型闭包：

1. 种子 = 自身 `Accessible.name` 调这两个 helper 的组件（本机 72 个）；
2. 传播 = 根类型在集合里、且自己没有覆盖 `Accessible.name` 的组件（闭包 156 个）；
3. 扫全库，凡是这些类型的实例且写了 `id:`，就产出 `automation<id>`。

本机 749 个名字（74%）来自这一步。只看 `Accessible.name` 的话这 749 个全部漏掉——
实测第一版就是这样，`automationbackgroudExportBtn` 这种真机上明明存在的名字一个都找不到。

**没写 `id:` 的实例，`nameForObject` 返回空串，AX 名字是空的，按名字找不到。**

### 3. `objectName` 点分路径 —— 前缀匹配

新一代命名，路径里插运行时内容：

```qml
objectName: viewModel.isFolder()
              ? "material.library.folder." + encodeURIComponent(viewModel.title) + ".open"
              : "material.library.item." + encodeURIComponent(alias) + "." + title + ".apply"
Accessible.role: Accessible.Button
Accessible.name: objectName
function triggerAutomationAction() { ... }   // 这个名字对应的业务动作，写在这里
```

这类**在 AX 里能按内容找**：要点某个文件名的素材条目，直接找
`material.library.item.` 开头、结尾是那个文件名的节点。旁边的 `triggerAutomationAction()`
函数体就是这个控件的语义说明，抽表时一起取出来当「动作」列。

提取这类**必须支持跨行读属性值**。QML 里三元和字符串拼接经常写成好几行，只读一行会把
表达式读断：实测只读一行时 `material.library.item.` 整条丢失，因为第一行只有 `!viewModel ? ""`。

### 4. 绑到可见文案 —— 只能按屏幕上的字找

`Accessible.name: text` / `modelData` / `modelData.label`。AX 名字就是本地化后的那行字。
这类没法静态给出确定名字，但能给出**它绑的是哪个 i18n key**，再查翻译表拿到中文。

## 四、把 i18n key 翻成人话

Qt 应用常见两种：`.qm`（Qt Linguist）和 gettext `.po`。本机样本用的是后者，
`Contents/Resources/po/zh-Hans.po`，17919 条。QML 里写 `i18n.tr("pc_export_cancel")`，
查表得「取消导出」。

有了这张表，抽出来的 id 表每一行都能带上**这个控件屏幕上显示什么**，
`automationbackgroudExportBtn` → 「收起至首页」。没有它，一张 1011 行的 id 表基本没法用。

## 五、AX 找不到的部分，走哪

三类，本机都遇到了：

| 情形 | 表现 | 走法 |
|---|---|---|
| 实例没写 `id:`，也没有字面量名 | AX 名字是空串 | 坐标；或先按可见文案定位邻居再算相对位置 |
| `objectName` 三元里另一支是 `""` | 只有一部分同类控件有名字 | 剪映时间线工具栏实测就是这样：一整排按钮里只有撤销/重做有 `editor.undo`/`editor.redo`，分割/删除/裁剪等全是空名 → 走快捷键 |
| 内容画在 canvas / 自绘控件里 | AX 树里只有一个容器节点 | 坐标 + 截图 |

**快捷键往往是最稳的那条路**，而且 Qt 应用经常把整张快捷键表以 JSON 落在用户目录里，
可以直接读，不用猜也不用翻菜单。本机样本：
`~/Movies/JianyingPro/User Data/Config/Shortcut/*.json`，5 套预设（Custom1-3 /
Final Cut Pro X / Premiere Pro），每套 **91 个动作名 → 键序列**。找这类文件的通用做法是
在应用的 Application Support / 用户数据目录下按 `shortcut|keymap|keybinding` 找。

一个坑：这些表里写的是 Qt 记法（`Ctrl+K`）。Qt 在 macOS 上默认把 `Ctrl` 渲染/匹配成 ⌘，
`Meta` 才是 ⌃。**注入时按哪个键要实测确认一次**，不要照字面发 ⌃。

## 六、复用这套方法的顺序

1. `desktop_app {op:"stack"}` 认出是 qt 栈。
2. `nm -a` 找 `qInitResources_*`；一条都没有就去找 `qRegisterResourceData` 的调用点。
   两条都跑一遍——基础控件库通常在第二条上。
3. 还原 QML，做 auto 命名类型的闭包，抽四类名字。
4. 找 `.po` / `.qm` 补中文。
5. 找用户目录下的快捷键 JSON。
6. 剩下的空名控件才上坐标。

工具在 `agentcut/capcut_driver/`：`qrc_dump.py`（还原 QRC，两种注册方式都覆盖）、
`automation_ids.py`（抽四类名字 + 类型闭包 + i18n 合并）、`func_refs.py`（按符号定点解
ARM64，取字面量引用和调用目标，对 718 MB 的库是秒级）、`str_xrefs.py`（反过来：给字符串
找引用它的函数，按 `LC_FUNCTION_STARTS` 定函数边界——这些库的局部符号被 strip 了，
「最近的前一个符号」能差 2 MB）、`qt_meta.py`（dump Qt moc 的类字符串表，属性/信号/枚举
都在里面，比全局 strings 有用得多）、`dis.sh`（按符号反汇编一段）。

同一套东西在剪映上的完整产出（1011 个名字 + 草稿 schema + 资源机制 + 付费门）在
`agentcut/capcut_driver/REVERSE-MAP.md`，可以当范例看。

## 七、工具链上踩到的两个坑（会让结论错，不是慢）

**`nm -a` 会为同一符号多打一行 stabs 条目**，第二列不是单字母类型，那一行的地址是别的
东西。直接取第一行会定位到错的函数。必须按「第二列是单字母符号类型」筛。

**命令行 objdump（Apple LLVM 16）在 `--macho` 模式下静默忽略 `--start-address` /
`--stop-address` / `--disassemble-symbols`**，一律从 `__text` 开头往下打，不报错。实测对
libFusionUI 传 `--start-address=0xaeb4`，打出来的是 `0x8334` 处的另一个函数；在 718 MB
的库上还会一直打到超时。可用的做法是：自己按符号表定位 → 切出那一段字节 → 包成一个最小
的 MH_OBJECT（`__TEXT,__text`，vmaddr 设成真实地址）→ 再喂给 objdump。`dis.sh` 就是这么做的。
