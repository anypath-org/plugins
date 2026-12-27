// 终端的配色。只改终端画面，按钮和设置仍跟随 AnyPath。
// 每行：底色 文字 光标 选中，再是 16 种颜色（先普通后加亮）。
const schemes = {
  "one-dark": ["One Dark", "282c34 abb2bf 528bff 3e4451 3f4451 e06c75 98c379 e5c07b 61afef c678dd 56b6c2 d7dae0 7f848e ef7b85 a9d18b efcb8a 74bdf7 d48ae8 68c5d1 ffffff"],
  dracula: ["Dracula", "282a36 f8f8f2 f8f8f2 44475a 21222c ff5555 50fa7b f1fa8c bd93f9 ff79c6 8be9fd f8f8f2 6272a4 ff6e6e 69ff94 ffffa5 d6acff ff92df a4ffff ffffff"],
  "tokyo-night": ["Tokyo Night", "1a1b26 c0caf5 c0caf5 283457 15161e f7768e 9ece6a e0af68 7aa2f7 bb9af7 7dcfff a9b1d6 565f89 ff899d b1dc81 ebbd7c 8db0ff c7a9ff a4daff c0caf5"],
  nord: ["Nord", "2e3440 d8dee9 d8dee9 434c5e 3b4252 bf616a a3be8c ebcb8b 81a1c1 b48ead 88c0d0 e5e9f0 616e88 bf616a a3be8c ebcb8b 81a1c1 b48ead 8fbcbb eceff4"],
  "gruvbox-dark": [tr("Gruvbox 深色"), "282828 ebdbb2 ebdbb2 504945 282828 cc241d 98971a d79921 458588 b16286 689d6a a89984 928374 fb4934 b8bb26 fabd2f 83a598 d3869b 8ec07c ebdbb2"],
  monokai: ["Monokai", "272822 f8f8f2 f8f8f0 49483e 272822 f92672 a6e22e f4bf75 66d9ef ae81ff a1efe4 f8f8f2 75715e f92672 a6e22e f4bf75 66d9ef ae81ff a1efe4 f9f8f5"],
  black: [tr("纯黑"), "000000 e6e6e6 ffffff 3a3a3a 1c1c1c ff5f56 5af78e f3f99d 57a5ff ff6ac1 9aedfe d0d0d0 808080 ff7b73 7dffa8 fbffb8 7dbbff ff8fd1 b8f4ff ffffff"],
  "solarized-dark": [tr("Solarized 深色"), "002b36 93a1a1 93a1a1 0d4654 073642 dc322f 859900 b58900 268bd2 d33682 2aa198 eee8d5 586e75 cb4b16 859900 b58900 839496 6c71c4 93a1a1 fdf6e3"],
  "solarized-light": [tr("Solarized 浅色"), "fdf6e3 586e75 586e75 e3dcc5 073642 dc322f 859900 b58900 268bd2 d33682 2aa198 93a1a1 586e75 cb4b16 859900 b58900 657b83 6c71c4 2aa198 073642"],
  "github-light": [tr("GitHub 浅色"), "ffffff 24292f 0969da b6d7ff 24292f cf222e 116329 7d4e00 0969da 8250df 1b7c83 6e7781 57606a a40e26 1a7f37 633c01 218bff a475f9 3192aa 57606a"],
};
const colorNames = ["black", "red", "green", "yellow", "blue", "magenta", "cyan", "white"];
function schemeTheme(id) {
  if (!Object.hasOwn(schemes, id)) return null;
  const [background, foreground, cursor, selectionBackground, ...rest] = schemes[id][1].split(" ").map((c) => "#" + c);
  const out = { background, foreground, cursor, cursorAccent: background, selectionBackground };
  colorNames.forEach((n, i) => {
    out[n] = rest[i];
    out["bright" + n[0].toUpperCase() + n.slice(1)] = rest[i + 8];
  });
  return out;
}
