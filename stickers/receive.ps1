# system.test.mjs 在 Windows 上用的另一个应用：收到 Ctrl+V 后把剪贴板里的内容写进文件。
param([string]$File)
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
$form = New-Object Windows.Forms.Form -Property @{ Text = 'stickers-receiver'; Width = 400; Height = 260; StartPosition = 'Manual'; Left = 40; Top = 40 }
$box = New-Object Windows.Forms.RichTextBox -Property @{ Dock = 'Fill' }
$form.Controls.Add($box)
$script:pasted = 0
$script:files = @()
$script:image = ''
$box.Add_KeyDown({
  param($s, $e)
  if ($e.Control -and $e.KeyCode -eq 'V') {
    $script:files = @([Windows.Forms.Clipboard]::GetFileDropList() | ForEach-Object { @{ name = [IO.Path]::GetFileName($_); bytes = (Get-Item -LiteralPath $_).Length } })
    $i = [Windows.Forms.Clipboard]::GetImage()
    $script:image = if ($i) { "$($i.Width)x$($i.Height)" } else { '' }
    $script:pasted++
  }
})
$timer = New-Object Windows.Forms.Timer -Property @{ Interval = 100 }
$timer.Add_Tick({
  $state = @{ active = [bool]([Windows.Forms.Form]::ActiveForm); text = $box.Text.Trim(); pasted = $script:pasted; files = @($script:files); image = $script:image; pictures = ([regex]::Matches($box.Rtf, '\\pict|\\object')).Count }
  [IO.File]::WriteAllText("$File.new", (ConvertTo-Json $state -Depth 4 -Compress))
  Move-Item -LiteralPath "$File.new" -Destination $File -Force
})
$timer.Start()
$form.Add_Shown({ $form.Activate(); $box.Focus() })
[Windows.Forms.Application]::Run($form)
