package main

import (
	"bytes"
	"compress/gzip"
	"reflect"
	"testing"

	"github.com/yunsur/douyin-mcp/douyin"
	"google.golang.org/protobuf/reflect/protoreflect"
)

func TestReadsCompressedFramesAndForwardsOnlyMonitoringMethods(t *testing.T) {
	response, err := douyin.ProtoNew("LiveResponse")
	if err != nil {
		t.Fatal(err)
	}
	list := response.Mutable(response.Descriptor().Fields().ByName("messagesList")).List()
	for _, fixture := range []struct {
		method string
		id     int64
	}{
		{"WebcastChatMessage", 1},
		{"WebcastLinkMessage", 2},
		{"WebcastLinkMicBattleMethod", 3},
		{"LinkMicBattleMethod", 3},
		{"WebcastLinkMicMethod", 4},
		{"WebcastLinkMicBattleFinishMethod", 5},
		{"WebcastControlMessage", 6},
	} {
		item := list.AppendMutable().Message()
		fields := item.Descriptor().Fields()
		item.Set(fields.ByName("method"), protoreflect.ValueOfString(fixture.method))
		item.Set(fields.ByName("msgId"), protoreflect.ValueOfInt64(fixture.id))
		item.Set(fields.ByName("payload"), protoreflect.ValueOfBytes([]byte{0x08, 0x01}))
	}
	response.Set(response.Descriptor().Fields().ByName("needAck"), protoreflect.ValueOfBool(true))
	response.Set(response.Descriptor().Fields().ByName("internalExt"), protoreflect.ValueOfString("fixture-ack"))
	var compressed bytes.Buffer
	writer := gzip.NewWriter(&compressed)
	data, err := douyin.ProtoMarshal(response)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := writer.Write(data); err != nil {
		t.Fatal(err)
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	const logID = uint64(1<<63 + 23)
	raw, err := makeFrame("msg", logID, compressed.Bytes())
	if err != nil {
		t.Fatal(err)
	}
	frame, live := decodePush(raw)
	if frame == nil || live == nil || !field(live, "needAck").Bool() || field(frame, "logId").Uint() != logID {
		t.Fatal("压缩帧或 ACK 元数据解析失败")
	}
	var got []string
	recent := newReplayWindow()
	send := func(evt event) { got = append(got, evt.Method) }
	emitMessages(live, send, recent)
	emitMessages(live, send, recent)
	want := []string{"WebcastLinkMessage", "WebcastLinkMicBattleMethod", "WebcastLinkMicBattleFinishMethod", "WebcastControlMessage"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("事件筛选或去重错误: got %v want %v", got, want)
	}
}
