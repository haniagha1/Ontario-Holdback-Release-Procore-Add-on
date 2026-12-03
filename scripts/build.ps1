# Builds the self-contained pages in dist/ from src/pages/*.html.
#
# Each page pulls in shared files with one-line directives, which this script replaces with the file contents:
#   <!-- @css path -->         -> <style>…</style>
#   <!-- @js path -->          -> <script>…</script>
#   <!-- @text id path -->     -> <script type="text/plain" id="id">…</script>   (code kept as text, e.g. the bookmark)
#   <!-- @base64 id path -->   -> <script type="text/plain" id="id">base64…</script>   (binary, e.g. the Word template)
# Paths are relative to the repository root. The output pages work when opened straight from disk.
#
# Usage:  powershell -ExecutionPolicy Bypass -File scripts\build.ps1
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$src  = Join-Path $root 'src\pages'
$dist = Join-Path $root 'dist'
New-Item -ItemType Directory -Force $dist | Out-Null

function Read-Source([string]$rel) {
  $path = Join-Path $root $rel
  if (-not (Test-Path -LiteralPath $path)) { throw "Missing include: $rel" }
  return $path
}

$directive = [regex]'(?m)^[ \t]*<!--\s*@(?<kind>css|js|text|base64)\s+(?:(?<id>[\w-]+)\s+)?(?<path>[^\s]+)\s*-->[ \t]*\r?$'
foreach ($page in Get-ChildItem $src -Filter *.html) {
  $html = Get-Content -Raw -Encoding UTF8 $page.FullName
  $out = $directive.Replace($html, {
    param($m)
    $kind = $m.Groups['kind'].Value; $id = $m.Groups['id'].Value; $rel = $m.Groups['path'].Value
    $path = Read-Source $rel
    if ($kind -eq 'base64') { return "<script type=`"text/plain`" id=`"$id`">" + [Convert]::ToBase64String([IO.File]::ReadAllBytes($path)) + '</script>' }
    $body = (Get-Content -Raw -Encoding UTF8 $path).TrimEnd()
    if ($kind -ne 'css' -and $body -match '</script') { throw "$rel contains '</script>' and can't be inlined" }
    switch ($kind) {
      'css'  { "<style>/* $rel */`n$body`n</style>" }
      'js'   { "<script>/* $rel */`n$body`n</script>" }
      'text' { "<script type=`"text/plain`" id=`"$id`">$body</script>" }
    }
  })
  if ($out -match '<!--\s*@(css|js|text|base64)\b') { throw "Unresolved directive in $($page.Name)" }
  $target = Join-Path $dist $page.Name
  [IO.File]::WriteAllText($target, $out, (New-Object Text.UTF8Encoding $false))
  Write-Host ("Built dist\{0} ({1:N0} KB)" -f $page.Name, ((Get-Item $target).Length / 1KB))
}

# Site icons and the link-preview image (src\public) are copied as they are.
$pub = Join-Path $root 'src\public'
if (Test-Path $pub) {
  foreach ($file in Get-ChildItem $pub -File) {
    Copy-Item $file.FullName (Join-Path $dist $file.Name) -Force
    Write-Host "Copied dist\$($file.Name)"
  }
}
