package ipc

import (
	"bytes"
	"encoding/binary"
	"errors"
	"io"
)

const (
	MaxFrameBytes = 1 << 20
	prefixBytes   = 4
)

var ErrInvalidFrame = errors.New("invalid IPC frame length")

// ReadFrame reads one length-prefixed payload from a stream. An empty stream returns io.EOF.
func ReadFrame(reader io.Reader) ([]byte, error) {
	var prefix [prefixBytes]byte
	if _, err := io.ReadFull(reader, prefix[:]); err != nil {
		return nil, err
	}
	length := binary.LittleEndian.Uint32(prefix[:])
	if length == 0 || length > MaxFrameBytes {
		return nil, ErrInvalidFrame
	}
	payload := make([]byte, length)
	if _, err := io.ReadFull(reader, payload); err != nil {
		if errors.Is(err, io.EOF) {
			return nil, io.ErrUnexpectedEOF
		}
		return nil, err
	}
	return payload, nil
}

// WriteFrame writes the length prefix and a JSON payload to a stream.
func WriteFrame(writer io.Writer, payload []byte) error {
	if len(payload) == 0 || len(payload) > MaxFrameBytes {
		return ErrInvalidFrame
	}
	buffer := takeBuffer()
	defer releaseBuffer(buffer)
	buffer.Write(payload)
	return writeFull(writer, prefix(buffer.Bytes()))
}

// Limit both the number and capacity of retained buffers. Public encoders
// return caller-owned slices; only synchronous writes borrow from this pool.
var frameBuffers = make(chan *bytes.Buffer, 16)

func takeBuffer() *bytes.Buffer {
	var buf *bytes.Buffer
	select {
	case buf = <-frameBuffers:
		buf.Reset()
	default:
		buf = new(bytes.Buffer)
	}
	buf.Write([]byte{0, 0, 0, 0})
	return buf
}

func releaseBuffer(buf *bytes.Buffer) {
	if buf.Cap() <= 64<<10 {
		select {
		case frameBuffers <- buf:
		default:
		}
	}
}

func prefix(frame []byte) []byte {
	binary.LittleEndian.PutUint32(frame, uint32(len(frame)-prefixBytes))
	return frame
}

// WriteEnvelope encodes after the reserved length field and writes once.
func WriteEnvelope(writer io.Writer, envelope Envelope) error {
	buffer := takeBuffer()
	defer releaseBuffer(buffer)
	frame, err := encodeInto(buffer, envelope)
	if err != nil {
		return err
	}
	return writeFull(writer, prefix(frame))
}

func writeFull(writer io.Writer, data []byte) error {
	for len(data) > 0 {
		n, err := writer.Write(data)
		if err != nil {
			return err
		}
		if n <= 0 || n > len(data) {
			return io.ErrShortWrite
		}
		data = data[n:]
	}
	return nil
}

// DecodeFrame accepts precisely one complete frame, with no trailing bytes.
func DecodeFrame(frame []byte) (Envelope, error) {
	if len(frame) < prefixBytes || len(frame)-prefixBytes != int(binary.LittleEndian.Uint32(frame[:prefixBytes])) {
		return nil, ErrInvalidFrame
	}
	return DecodeEnvelope(frame[prefixBytes:])
}

func EncodeFrame(envelope Envelope) ([]byte, error) {
	frame, err := encodeInto(bytes.NewBuffer(make([]byte, prefixBytes, 512)), envelope)
	if err != nil {
		return nil, err
	}
	return prefix(frame), nil
}
