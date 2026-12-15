package policy

import (
	"context"
	"encoding/binary"
	"errors"
	"io"
	"net"
	"strconv"
	"time"
)

var errSOCKS = errors.New("SOCKS5 connection failed")

func socksDialer(d *net.Dialer, proxy string) func(context.Context, string, string) (net.Conn, error) {
	return func(ctx context.Context, network, target string) (net.Conn, error) {
		conn, err := d.DialContext(ctx, "tcp", proxy)
		if err != nil {
			return nil, err
		}
		stop := context.AfterFunc(ctx, func() { conn.Close() })
		err = conn.SetDeadline(time.Now().Add(15 * time.Second))
		if err == nil {
			err = socksConnect(conn, target)
		}
		if !stop() {
			err = ctx.Err()
		}
		if err == nil {
			err = conn.SetDeadline(time.Time{})
		}
		if err != nil {
			conn.Close()
			return nil, err
		}
		return conn, nil
	}
}

// RFC 1928 CONNECT, no authentication. Send domain names to the proxy for
// resolution and consume exactly the bound address, leaving tunnel data intact.
func socksConnect(conn io.ReadWriter, target string) error {
	host, port, err := net.SplitHostPort(target)
	if err != nil {
		return errSOCKS
	}
	number, err := strconv.ParseUint(port, 10, 16)
	if err != nil || number == 0 || len(host) == 0 || len(host) > 255 {
		return errSOCKS
	}
	if _, err = conn.Write([]byte{5, 1, 0}); err != nil {
		return err
	}
	var reply [4]byte
	if _, err = io.ReadFull(conn, reply[:2]); err != nil || reply[0] != 5 || reply[1] != 0 {
		return errSOCKS
	}
	request := []byte{5, 1, 0}
	ip := net.ParseIP(host)
	switch {
	case ip.To4() != nil:
		request = append(append(request, 1), ip.To4()...)
	case ip != nil:
		request = append(append(request, 4), ip.To16()...)
	default:
		request = append(append(request, 3, byte(len(host))), host...)
	}
	if _, err = conn.Write(binary.BigEndian.AppendUint16(request, uint16(number))); err != nil {
		return err
	}
	if _, err = io.ReadFull(conn, reply[:]); err != nil || reply[0] != 5 || reply[1] != 0 || reply[2] != 0 {
		return errSOCKS
	}
	var n int64
	switch reply[3] {
	case 1:
		n = 4
	case 4:
		n = 16
	case 3:
		if _, err = io.ReadFull(conn, reply[:1]); err != nil || reply[0] == 0 {
			return errSOCKS
		}
		n = int64(reply[0])
	default:
		return errSOCKS
	}
	_, err = io.CopyN(io.Discard, conn, n+2)
	return err
}
