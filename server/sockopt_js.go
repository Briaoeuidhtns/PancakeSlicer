package main

import "syscall"

func reuseAddr(string, string, syscall.RawConn) error { return syscall.ENOSYS }
