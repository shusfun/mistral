//go:build linux

package peer

import (
	"bufio"
	"encoding/binary"
	"net"
	"os"
	"strconv"
	"strings"
)

const (
	tcpStateEstablished = 0x01
	tcpStateTimeWait    = 0x06
	tcpStateListen      = 0x0A
)

func lookupPeer(serverPort, clientPort uint16) (info Info) {
	defer func() {
		_ = recover()
	}()
	if serverPort == 0 || clientPort == 0 {
		return Info{}
	}
	pid, ok := lookupPID(serverPort, clientPort)
	if !ok || pid == 0 {
		return Info{}
	}
	info.PID = pid
	exe := exePath(pid)
	if exe == "" {
		return info
	}
	info.Exe = exe
	info.Known = true
	info.ParentExe = parentExe(pid)
	return info
}

func lookupPeerExe(serverPort, clientPort uint16) (pid uint32, exe string) {
	defer func() {
		_ = recover()
	}()
	if serverPort == 0 || clientPort == 0 {
		return 0, ""
	}
	pid, ok := lookupPID(serverPort, clientPort)
	if !ok || pid == 0 {
		return 0, ""
	}
	return pid, exePath(pid)
}

func lookupPID(serverPort, clientPort uint16) (uint32, bool) {
	inode, ok := lookupSocketInode("/proc/net/tcp", false, serverPort, clientPort)
	if !ok {
		inode, ok = lookupSocketInode("/proc/net/tcp6", true, serverPort, clientPort)
	}
	if !ok || inode == "" {
		return 0, false
	}
	return findPIDBySocketInode(inode)
}

func lookupSocketInode(path string, ipv6 bool, serverPort, clientPort uint16) (string, bool) {
	f, err := os.Open(path)
	if err != nil {
		return "", false
	}
	defer f.Close()

	var fallback string
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		inode, established, ok := parseProcNetTCPLine(sc.Text(), ipv6, serverPort, clientPort)
		if !ok {
			continue
		}
		if established {
			return inode, true
		}
		if fallback == "" {
			fallback = inode
		}
	}
	if fallback != "" {
		return fallback, true
	}
	return "", false
}

func parseProcNetTCPLine(line string, ipv6 bool, serverPort, clientPort uint16) (inode string, established bool, ok bool) {
	fields := strings.Fields(line)
	if len(fields) < 10 || fields[0] == "sl" {
		return "", false, false
	}
	state, err := strconv.ParseUint(fields[3], 16, 8)
	if err != nil || state == tcpStateListen || state == tcpStateTimeWait {
		return "", false, false
	}
	localIP, localPort, ok := parseProcAddrPort(fields[1], ipv6)
	if !ok || localPort != clientPort || !localIP.IsLoopback() {
		return "", false, false
	}
	remIP, remPort, ok := parseProcAddrPort(fields[2], ipv6)
	if !ok || remPort != serverPort || !remIP.IsLoopback() {
		return "", false, false
	}
	inode = fields[9]
	if inode == "" || inode == "0" || !isAllDigits(inode) {
		return "", false, false
	}
	return inode, state == tcpStateEstablished, true
}

func parseProcAddrPort(s string, ipv6 bool) (net.IP, uint16, bool) {
	ipHex, portHex, ok := strings.Cut(s, ":")
	if !ok || portHex == "" {
		return nil, 0, false
	}
	port, err := strconv.ParseUint(portHex, 16, 16)
	if err != nil || port == 0 {
		return nil, 0, false
	}
	if !ipv6 {
		if len(ipHex) != 8 {
			return nil, 0, false
		}
		v, err := strconv.ParseUint(ipHex, 16, 32)
		if err != nil {
			return nil, 0, false
		}
		var b [4]byte
		binary.NativeEndian.PutUint32(b[:], uint32(v))
		return net.IPv4(b[0], b[1], b[2], b[3]), uint16(port), true
	}
	if len(ipHex) != 32 {
		return nil, 0, false
	}
	var b [16]byte
	for i := 0; i < 4; i++ {
		v, err := strconv.ParseUint(ipHex[i*8:i*8+8], 16, 32)
		if err != nil {
			return nil, 0, false
		}
		binary.NativeEndian.PutUint32(b[i*4:i*4+4], uint32(v))
	}
	return net.IP(b[:]), uint16(port), true
}

func findPIDBySocketInode(inode string) (uint32, bool) {
	target := "socket:[" + inode + "]"
	selfPID := uint32(os.Getpid())
	if procHasSocketInode("/proc/self/fd", target) {
		return selfPID, true
	}

	entries, err := os.ReadDir("/proc")
	if err != nil {
		return 0, false
	}
	for _, entry := range entries {
		name := entry.Name()
		if !entry.IsDir() || !isAllDigits(name) {
			continue
		}
		pid64, err := strconv.ParseUint(name, 10, 32)
		if err != nil || pid64 == 0 || uint32(pid64) == selfPID {
			continue
		}
		if procHasSocketInode("/proc/"+name+"/fd", target) {
			return uint32(pid64), true
		}
	}
	return 0, false
}

func procHasSocketInode(fdDir, target string) bool {
	fds, err := os.ReadDir(fdDir)
	if err != nil {
		return false
	}
	for _, fd := range fds {
		link, err := os.Readlink(fdDir + "/" + fd.Name())
		if err == nil && link == target {
			return true
		}
	}
	return false
}

func exePath(pid uint32) string {
	if pid == 0 {
		return ""
	}
	path, err := os.Readlink("/proc/" + strconv.FormatUint(uint64(pid), 10) + "/exe")
	if err != nil {
		return ""
	}
	return path
}

func parentExe(pid uint32) string {
	if pid == 0 {
		return ""
	}
	data, err := os.ReadFile("/proc/" + strconv.FormatUint(uint64(pid), 10) + "/stat")
	if err != nil {
		return ""
	}
	ppid := parseProcStatPPID(string(data))
	if ppid == 0 || ppid == pid {
		return ""
	}
	return exePath(ppid)
}

func parseProcStatPPID(stat string) uint32 {
	idx := strings.LastIndexByte(stat, ')')
	if idx < 0 || idx+1 >= len(stat) {
		return 0
	}
	fields := strings.Fields(stat[idx+1:])
	if len(fields) < 2 {
		return 0
	}
	ppid, err := strconv.ParseUint(fields[1], 10, 32)
	if err != nil {
		return 0
	}
	return uint32(ppid)
}

func isAllDigits(s string) bool {
	if s == "" {
		return false
	}
	for i := 0; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return false
		}
	}
	return true
}
