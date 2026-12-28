# corps 品牌套件

| 文件 | 用在哪 |
| --- | --- |
| `icon.svg` | 方形图标 (绿底 + 两道白 V 形 + 金点)。头像 / favicon / 应用图标。`site/assets/logo.svg`、`docs/images/logo.svg` 是它的拷贝 |
| `mark.svg` | 仅图形、透明底。已有底色的地方 (深色页脚、徽章、贴纸) |
| `logo-light.svg` / `logo-dark.svg` | 横版主 logo (图标 + 单线字标), 浅底 / 深底各一份。README 顶部用 |
| `png/` | 导出位图: `icon-{512,256,180,64,32,16}.png`、`mark-512.png`、`logo-{light,dark}-1000.png` |
| `alt/` | 备选稿 (旧「人物 + 军帽」、「行军纵队」), 不在任何页面使用 |

色: 品牌绿 `#07C160` · 强调金 `#FFD24A` (浅底透明版用 `#E5A400`) · 字标深墨 `#0F2B1D` / 浅墨 `#E7EEE8`。

改了 SVG 后重新导出 PNG: 用 `playwright` (见 `scripts/shot-setup.sh`) 把 svg 按目标尺寸截成透明底 png, 再把 `icon.svg` 拷到 `site/assets/logo.svg` 与 `docs/images/logo.svg`、`icon-512.png` 拷到 `docs/images/icon.png`、`icon-32.png` / `icon-180.png` 拷到 `site/assets/` 的 `favicon-32.png` / `apple-touch-icon.png`。
