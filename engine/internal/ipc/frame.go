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
	var prefix [prefixBytes]byte
	binary.LittleEndian.PutUint32(prefix[:], uint32(len(payload)))
	if err := writeFull(writer, prefix[:]); err != nil {
		return err
	}
	return writeFull(writer, payload)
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
	payload, err := EncodeEnvelope(envelope)
	if err != nil {
		return nil, err
	}
	buffer := bytes.NewBuffer(make([]byte, 0, prefixBytes+len(payload)))
	if err := WriteFrame(buffer, payload); err != nil {
		return nil, err
	}
	return buffer.Bytes(), nil
}
