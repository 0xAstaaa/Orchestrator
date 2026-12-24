@echo off
title Orchestrator
node "%~dp0bin\orchestrate.mjs"
if errorlevel 1 pause
