//go:build !js

package main

import (
	"context"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"time"
)

type engineCommand struct{ *exec.Cmd }

func newEngineCommand(ctx context.Context, tool string, args ...string) *engineCommand {
	return &engineCommand{exec.CommandContext(ctx, tool, args...)}
}

func (cmd *engineCommand) exitCode() int { return cmd.ProcessState.ExitCode() }

func (m *JobManager) supportFinsCommand(ctx context.Context, j *Job, input, output string) *engineCommand {
	if m.cfg.SupportFinsNode == "" || m.cfg.SupportFinsCLI == "" {
		supportFinsFailure(j, "support_fins_unavailable", "is not available in this server installation.")
		return nil
	}
	args := []string{
		"--max-old-space-size=384", m.cfg.SupportFinsCLI,
		input, "-o", output,
		"--fins-only", "--json",
		"--nozzle", strconv.FormatFloat(j.Request.SupportFinsNozzle, 'f', -1, 64),
		"--layer-height", strconv.FormatFloat(j.Request.SupportFinsLayer, 'f', -1, 64),
	}
	j.log("server", "support-fins-node "+quoteArgs(args))
	cmd := newEngineCommand(ctx, m.cfg.SupportFinsNode, args...)
	cmd.Env = append(engineEnv(filepath.Join(j.Dir, "tmp")), "ELECTRON_RUN_AS_NODE=1")
	if runtime.GOOS == "linux" && !m.cfg.SupportFinsElectron {
		if err := limitProcessMemory(cmd.Cmd, supportFinsMemoryMB, supportFinsFileMB); err != nil {
			supportFinsFailure(j, "support_fins_setup_failed", "could not limit its helper process: "+sanitizeToolError(err))
			return nil
		}
	}
	configureJobProcess(cmd.Cmd)
	cmd.WaitDelay = 5 * time.Second
	return cmd
}
