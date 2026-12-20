# CARMEN — One-Command Full Capability Docker Installer (Windows 10/11 PowerShell)
# Runs the complete 18-step idempotent Docker installation workflow.
$ErrorActionPreference = "Stop"
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
& (Join-Path $ScriptDir "carmen.ps1") install @args
exit $LASTEXITCODE
