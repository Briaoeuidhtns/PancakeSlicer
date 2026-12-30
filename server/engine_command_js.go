//go:build js && wasm

package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os/exec"
	"syscall/js"
)

type engineCommand struct {
	*exec.Cmd
	ctx    context.Context
	fins   js.Value
	done   chan struct{}
	output js.Func
	finish js.Func
	stop   func() bool
	status int
	err    error
}

func newEngineCommand(ctx context.Context, tool string, args ...string) *engineCommand {
	return &engineCommand{Cmd: exec.Command(tool, args...), ctx: ctx, status: -1}
}

func lineBufferedCommand(ctx context.Context, tool string, args []string) (*engineCommand, error) {
	return newEngineCommand(ctx, tool, args...), nil
}

func (m *JobManager) supportFinsCommand(ctx context.Context, j *Job, input, output string) *engineCommand {
	cmd := newEngineCommand(ctx, "/runtime/support-fins.mjs")
	cmd.fins = js.ValueOf(map[string]any{
		"input": input, "output": output,
		"nozzle": j.Request.SupportFinsNozzle, "height": j.Request.SupportFinsLayer,
	})
	return cmd
}

func jsStrings(items []string) js.Value {
	array := js.Global().Get("Array").New(len(items))
	for i, item := range items {
		array.SetIndex(i, item)
	}
	return array
}

func (cmd *engineCommand) Start() error {
	if err := cmd.ctx.Err(); err != nil {
		return err
	}
	cmd.done = make(chan struct{})
	cmd.output = js.FuncOf(func(_ js.Value, values []js.Value) any {
		writer := cmd.Stdout
		if values[0].String() == "stderr" {
			writer = cmd.Stderr
		}
		if writer != nil {
			_, _ = io.WriteString(writer, values[1].String())
		}
		return nil
	})
	cmd.finish = js.FuncOf(func(_ js.Value, values []js.Value) any {
		cmd.status = values[0].Int()
		if message := values[1].String(); message != "" {
			cmd.err = errors.New("browser engine: " + message)
		} else if cmd.status != 0 {
			cmd.err = fmt.Errorf("engine exited with status %d", cmd.status)
		}
		close(cmd.done)
		return nil
	})
	cancel := js.Global().Call("orcaEngineRun", jsStrings(cmd.Args[1:]), cmd.Dir, jsStrings(cmd.Env), cmd.fins, cmd.output, cmd.finish)
	cmd.stop = context.AfterFunc(cmd.ctx, func() { cancel.Invoke() })
	return nil
}

func (cmd *engineCommand) Wait() error {
	<-cmd.done
	cmd.stop()
	cmd.output.Release()
	cmd.finish.Release()
	if err := cmd.ctx.Err(); err != nil {
		return err
	}
	return cmd.err
}

func (cmd *engineCommand) exitCode() int { return cmd.status }

func (cmd *engineCommand) Run() error {
	if err := cmd.Start(); err != nil {
		return err
	}
	return cmd.Wait()
}

func (cmd *engineCommand) CombinedOutput() ([]byte, error) {
	var buf bytes.Buffer
	cmd.Stdout, cmd.Stderr = &buf, &buf
	err := cmd.Run()
	return buf.Bytes(), err
}

func (cmd *engineCommand) Output() ([]byte, error) {
	var buf bytes.Buffer
	cmd.Stdout = &buf
	err := cmd.Run()
	return buf.Bytes(), err
}
