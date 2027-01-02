//go:build !windows && !linux

package peer

func lookupPeer(serverPort, clientPort uint16) Info {
	return Info{}
}

func lookupPeerExe(serverPort, clientPort uint16) (uint32, string) {
	return 0, ""
}
