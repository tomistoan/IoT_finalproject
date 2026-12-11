#include <Arduino.h>
#include <Wire.h>
#include <SPI.h>
#include <WiFi.h>
#include <PubSubClient.h>
#include <LiquidCrystal_I2C.h>
#include <DHT.h>
#include <Adafruit_NeoPixel.h>
#include <MFRC522.h>
#include <ESP32Servo.h>
#include <Adafruit_GFX.h>
#include <Adafruit_SSD1306.h>
#include <RTClib.h>

// ====== WIFI + MQTT ======
const char* WIFI_SSID = "Wokwi-GUEST";
const char* WIFI_PASS = "";
const char* MQTT_HOST = "broker.emqx.io";      // phải cùng broker với trang web
const uint16_t MQTT_PORT = 1883;

#define TOPIC_BASE       "lhtoan/esp32"
#define TOPIC_TEMP       TOPIC_BASE "/temp"
#define TOPIC_HUMI       TOPIC_BASE "/humi"
#define TOPIC_LED        TOPIC_BASE "/led"
#define TOPIC_SERVO      TOPIC_BASE "/servo"
#define TOPIC_CARD       TOPIC_BASE "/card"
#define TOPIC_GAS        TOPIC_BASE "/gas"
#define TOPIC_ALARM      TOPIC_BASE "/alarm"
#define TOPIC_PUMP       TOPIC_BASE "/pump"
#define TOPIC_PUMP_MODE  TOPIC_BASE "/pumpmode"
#define TOPIC_CMD_SERVO  TOPIC_BASE "/cmd/servo"
#define TOPIC_CMD_LED    TOPIC_BASE "/cmd/led"
#define TOPIC_CMD_PUMP   TOPIC_BASE "/cmd/pump"

// ====== KHAI BÁO CHÂN ======
#define LCD_ADDR     0x27
#define LCD_SDA_PIN  25
#define LCD_SCL_PIN  26
#define DHT_PIN      4
#define DHT_TYPE     DHT22
#define LED_PIN      5
#define LED_COUNT    16
#define SERVO_PIN    17
#define RFID_SS_PIN  21
#define RFID_RST_PIN 22

#define GAS_AO_PIN   34
#define GAS_DO_PIN   35
#define BUZZER_PIN   27
#define I2C2_SDA_PIN 32
#define I2C2_SCL_PIN 33
#define OLED_ADDR    0x3C
#define OLED_W       128
#define OLED_H       64

#define RELAY_PIN        14
#define RELAY_ACTIVE_HIGH true

// ====== CẤU HÌNH BÁO ĐỘNG GAS ======
const int GAS_THRESHOLD  = 2000;
const int GAS_HYSTERESIS = 200;
const uint32_t BUZZER_FREQ = 2000;
const unsigned long BEEP_INTERVAL = 250;

// ====== CẤU HÌNH MÁY BƠM ======
const float PUMP_ON_TEMP  = 35.0;
const float PUMP_HYSTERESIS = 1.0;

// ====== CHU KỲ GỬI DỮ LIỆU ======
const unsigned long PUBLISH_INTERVAL = 1000;   // [MỚI] cứ 2 giây gửi một lượt dữ liệu lên web

// ====== ĐỐI TƯỢNG ======
LiquidCrystal_I2C lcd(LCD_ADDR, 16, 2);
DHT dht(DHT_PIN, DHT_TYPE);
Adafruit_NeoPixel ring(LED_COUNT, LED_PIN, NEO_GRB + NEO_KHZ800);
MFRC522 rfid(RFID_SS_PIN, RFID_RST_PIN);
Servo myServo;
WiFiClient wifiClient;
PubSubClient mqtt(wifiClient);
Adafruit_SSD1306 display(OLED_W, OLED_H, &Wire1, -1);
RTC_DS1307 rtc;

// ====== TRẠNG THÁI ======
const uint8_t SERVO_CLOSE_ANGLE = 0;
const uint8_t SERVO_OPEN_ANGLE  = 90;
const unsigned long COLOR_INTERVAL = 3000;

bool servoOpen = false;
bool autoColor = true;
uint8_t colorIndex = 0;
float temperature = 0, humidity = 0;
bool dhtValid = false;             // [MỚI] đã có ít nhất một lần đọc DHT22 hợp lệ
unsigned long lastDhtRead = 0, lastCardTime = 0, lastColorChange = 0, lastMqttTry = 0;

int gasValue = 0;
bool gasAlarm = false;
bool buzzerOn = false;
bool oledOk = false, rtcOk = false;
unsigned long lastGasRead = 0, lastOled = 0, lastBeep = 0, lastPub = 0;   // [MỚI] lastGasPub đổi thành lastPub

bool pumpOn = false;
bool pumpAuto = true;

const char* colorNames[3] = {"RED", "YEL", "BLUE"};
const char* colorFull[3]  = {"RED", "YELLOW", "BLUE"};

uint32_t getColor(uint8_t idx) {
  switch (idx) {
    case 0:  return ring.Color(255, 0, 0);
    case 1:  return ring.Color(255, 200, 0);
    default: return ring.Color(0, 0, 255);
  }
}

// ====== CÒI ======
#define BUZZER_CH 8

void buzzerInit() {
#if defined(ESP_ARDUINO_VERSION_MAJOR) && ESP_ARDUINO_VERSION_MAJOR >= 3
  ledcAttach(BUZZER_PIN, BUZZER_FREQ, 8);
#else
  ledcSetup(BUZZER_CH, BUZZER_FREQ, 8);
  ledcAttachPin(BUZZER_PIN, BUZZER_CH);
#endif
}

void buzzerTone(uint32_t freq) {
#if defined(ESP_ARDUINO_VERSION_MAJOR) && ESP_ARDUINO_VERSION_MAJOR >= 3
  ledcWriteTone(BUZZER_PIN, freq);
#else
  ledcWriteTone(BUZZER_CH, freq);
#endif
}

void handleBuzzer() {
  if (!gasAlarm) return;
  if (millis() - lastBeep >= BEEP_INTERVAL) {
    lastBeep = millis();
    buzzerOn = !buzzerOn;
    buzzerTone(buzzerOn ? BUZZER_FREQ : 0);
  }
}

// ====== LCD 16x2 ======
void updateLCD() {
  char line1[17], line2[17];
  snprintf(line1, sizeof(line1), "T:%.1fC H:%.0f%%", temperature, humidity);
  snprintf(line2, sizeof(line2), "LED:%-4s S:%-5s",
           colorNames[colorIndex], servoOpen ? "OPEN" : "CLOSE");
  lcd.setCursor(0, 0);
  lcd.print("                ");
  lcd.setCursor(0, 0);
  lcd.print(line1);
  lcd.setCursor(0, 1);
  lcd.print(line2);
}

// ====== OLED ======
void updateOLED() {
  if (!oledOk) return;

  char timeStr[9] = "--:--:--";
  char dateStr[11] = "--/--/----";
  if (rtcOk) {
    DateTime now = rtc.now();
    snprintf(timeStr, sizeof(timeStr), "%02d:%02d:%02d", now.hour(), now.minute(), now.second());
    snprintf(dateStr, sizeof(dateStr), "%02d/%02d/%04d", now.day(), now.month(), now.year());
  }

  display.clearDisplay();
  display.setTextColor(SSD1306_WHITE);

  display.setTextSize(2);
  display.setCursor(0, 0);
  display.print(timeStr);

  display.setTextSize(1);
  display.setCursor(0, 19);
  display.print(dateStr);

  display.setCursor(74, 19);
  display.print(pumpOn ? "BOM:ON" : "BOM:OFF");

  display.setCursor(0, 32);
  display.print("Gas: ");
  display.print(gasValue);
  display.print(" / 4095");

  int barW = map(gasValue, 0, 4095, 0, 124);
  int thX  = 2 + map(GAS_THRESHOLD, 0, 4095, 0, 124);
  display.drawRect(0, 43, 128, 8, SSD1306_WHITE);
  display.fillRect(2, 45, barW, 4, SSD1306_WHITE);
  display.drawFastVLine(thX, 41, 12, SSD1306_WHITE);

  display.setCursor(0, 56);
  display.print(gasAlarm ? "!!! BAO DONG GAS !!!" : "An toan");

  display.display();
}

// ====== MQTT ======
void publishLed()      { if (mqtt.connected()) mqtt.publish(TOPIC_LED, colorFull[colorIndex], true); }
void publishServo()    { if (mqtt.connected()) mqtt.publish(TOPIC_SERVO, servoOpen ? "OPEN" : "CLOSE", true); }
void publishAlarm()    { if (mqtt.connected()) mqtt.publish(TOPIC_ALARM, gasAlarm ? "ALARM" : "OK", true); }
void publishPump()     { if (mqtt.connected()) mqtt.publish(TOPIC_PUMP, pumpOn ? "ON" : "OFF", true); }
void publishPumpMode() { if (mqtt.connected()) mqtt.publish(TOPIC_PUMP_MODE, pumpAuto ? "AUTO" : "MANUAL", true); }

// [MỚI] Gửi TOÀN BỘ dữ liệu lên web, gọi mỗi 2 giây dù giá trị có đổi hay không
void publishAll() {
  if (!mqtt.connected()) {
    Serial.println("Chua ket noi MQTT, bo qua lan gui nay");
    return;
  }
  bool ok = true;
  if (dhtValid) {                                   // dùng giá trị hợp lệ gần nhất, không bị mất khi DHT22 đọc lỗi
    ok &= mqtt.publish(TOPIC_TEMP, String(temperature, 1).c_str());
    ok &= mqtt.publish(TOPIC_HUMI, String(humidity, 0).c_str());
  }
  ok &= mqtt.publish(TOPIC_GAS, String(gasValue).c_str());
  publishAlarm();
  publishPump();
  publishPumpMode();
  publishServo();
  publishLed();
  Serial.printf("Gui T=%.1f H=%.0f Gas=%d ok=%d\n", temperature, humidity, gasValue, ok);
}

void setColor(uint8_t idx) {
  colorIndex = idx;
  uint32_t c = getColor(idx);
  for (int i = 0; i < LED_COUNT; i++) ring.setPixelColor(i, c);
  ring.show();
  updateLCD();
  publishLed();
}

void setServo(bool open) {
  servoOpen = open;
  myServo.write(open ? SERVO_OPEN_ANGLE : SERVO_CLOSE_ANGLE);
  updateLCD();
  publishServo();
}

// ====== MÁY BƠM (RELAY) ======
void setPump(bool on) {
  pumpOn = on;
  digitalWrite(RELAY_PIN, (on == RELAY_ACTIVE_HIGH) ? HIGH : LOW);
  Serial.printf("May bom: %s | che do: %s (T=%.1fC)\n",
                on ? "BAT" : "TAT", pumpAuto ? "AUTO" : "MANUAL", temperature);
  publishPump();
  updateOLED();
}

void updatePump() {
  if (!pumpAuto) return;
  if (!pumpOn && temperature > PUMP_ON_TEMP) {
    setPump(true);
  } else if (pumpOn && temperature <= PUMP_ON_TEMP - PUMP_HYSTERESIS) {
    setPump(false);
  }
}

// ====== GAS ======
void updateGas() {
  gasValue = analogRead(GAS_AO_PIN);

  if (!gasAlarm && gasValue >= GAS_THRESHOLD) {
    gasAlarm = true;
    buzzerOn = false;
    lastBeep = 0;
    Serial.printf("CANH BAO GAS! gia tri = %d\n", gasValue);
    publishAlarm();
    updateOLED();
  } else if (gasAlarm && gasValue < GAS_THRESHOLD - GAS_HYSTERESIS) {
    gasAlarm = false;
    buzzerOn = false;
    buzzerTone(0);
    Serial.printf("Gas ve muc an toan: %d\n", gasValue);
    publishAlarm();
    updateOLED();
  }
}

// Nhận lệnh từ web
void onMessage(char* topic, byte* payload, unsigned int len) {
  String msg;
  for (unsigned int i = 0; i < len; i++) msg += (char)payload[i];
  msg.trim();
  msg.toUpperCase();
  Serial.printf("MQTT [%s]: %s\n", topic, msg.c_str());

  if (strcmp(topic, TOPIC_CMD_SERVO) == 0) {
    if (msg == "OPEN")        setServo(true);
    else if (msg == "CLOSE")  setServo(false);
    else if (msg == "TOGGLE") setServo(!servoOpen);
  } else if (strcmp(topic, TOPIC_CMD_LED) == 0) {
    if (msg == "AUTO") {
      autoColor = true;
      lastColorChange = millis();
    } else if (msg == "RED")    { autoColor = false; setColor(0); }
    else if (msg == "YELLOW")   { autoColor = false; setColor(1); }
    else if (msg == "BLUE")     { autoColor = false; setColor(2); }
  } else if (strcmp(topic, TOPIC_CMD_PUMP) == 0) {
    if (msg == "AUTO") {
      pumpAuto = true;
      publishPumpMode();
      updatePump();
    } else if (msg == "ON") {
      pumpAuto = false;
      publishPumpMode();
      setPump(true);
    } else if (msg == "OFF") {
      pumpAuto = false;
      publishPumpMode();
      setPump(false);
    }
  }
}

void connectMqtt() {
  if (WiFi.status() != WL_CONNECTED || mqtt.connected()) return;
  if (millis() - lastMqttTry < 5000) return;   // lỗi thì 5 giây sau mới thử lại
  lastMqttTry = millis();

  String clientId = "esp32-lhtoan-" + String((uint32_t)esp_random(), HEX);
  Serial.print("Ket noi MQTT... ");
  if (mqtt.connect(clientId.c_str())) {
    Serial.println("OK");
    mqtt.subscribe(TOPIC_CMD_SERVO);
    mqtt.subscribe(TOPIC_CMD_LED);
    mqtt.subscribe(TOPIC_CMD_PUMP);
    publishAll();                      // [MỚI] vừa nối lại là gửi ngay, không chờ hết 2 giây
    lastPub = millis();
  } else {
    Serial.printf("loi, rc=%d\n", mqtt.state());
  }
}

void handleCard() {
  setServo(!servoOpen);

  String uid = "";
  for (byte i = 0; i < rfid.uid.size; i++) {
    char b[4];
    snprintf(b, sizeof(b), "%02X", rfid.uid.uidByte[i]);
    uid += b;
    if (i < rfid.uid.size - 1) uid += ":";
  }
  Serial.printf("The UID: %s | Servo: %s\n", uid.c_str(), servoOpen ? "OPEN" : "CLOSE");
  if (mqtt.connected()) mqtt.publish(TOPIC_CARD, uid.c_str());
}

void setup() {
  pinMode(RELAY_PIN, OUTPUT);
  digitalWrite(RELAY_PIN, RELAY_ACTIVE_HIGH ? LOW : HIGH);

  Serial.begin(115200);

  Wire.begin(LCD_SDA_PIN, LCD_SCL_PIN);
  lcd.init();
  lcd.backlight();
  lcd.setCursor(0, 0);
  lcd.print("Ket noi WiFi...");

  Wire1.begin(I2C2_SDA_PIN, I2C2_SCL_PIN);
  oledOk = display.begin(SSD1306_SWITCHCAPVCC, OLED_ADDR);
  if (!oledOk) Serial.println("Khong tim thay OLED!");
  rtcOk = rtc.begin(&Wire1);
  if (!rtcOk) {
    Serial.println("Khong tim thay DS1307!");
  } else if (!rtc.isrunning()) {
    rtc.adjust(DateTime(F(__DATE__), F(__TIME__)));
  }

  pinMode(GAS_AO_PIN, INPUT);
  pinMode(GAS_DO_PIN, INPUT);
  buzzerInit();
  buzzerTone(0);

  dht.begin();

  ring.begin();
  ring.setBrightness(80);

  myServo.setPeriodHertz(50);
  myServo.attach(SERVO_PIN, 500, 2400);
  myServo.write(SERVO_CLOSE_ANGLE);

  SPI.begin(18, 19, 23, RFID_SS_PIN);
  rfid.PCD_Init();

  WiFi.begin(WIFI_SSID, WIFI_PASS, 6);
  unsigned long t0 = millis();
  while (WiFi.status() != WL_CONNECTED && millis() - t0 < 10000) delay(200);
  Serial.println(WiFi.status() == WL_CONNECTED ? "WiFi OK" : "WiFi that bai");

  mqtt.setServer(MQTT_HOST, MQTT_PORT);
  mqtt.setCallback(onMessage);
  mqtt.setKeepAlive(60);
  mqtt.setSocketTimeout(5);

  lcd.clear();
  setColor(0);
  lastColorChange = millis();
  updateGas();
  updateOLED();
}

void loop() {
  connectMqtt();
  mqtt.loop();

  // Báo ra Serial khi bị rớt kết nối MQTT
  static bool wasConn = false;
  bool nowConn = mqtt.connected();
  if (wasConn && !nowConn) Serial.printf("MQTT roi ket noi, state=%d\n", mqtt.state());
  wasConn = nowConn;

  // Tự đổi màu LED (chỉ khi ở chế độ AUTO)
  if (autoColor && millis() - lastColorChange >= COLOR_INTERVAL) {
    lastColorChange = millis();
    setColor((colorIndex + 1) % 3);
  }

  // Đọc DHT22 mỗi 2 giây. [MỚI] Đọc lỗi thì giữ giá trị cũ, KHÔNG chặn việc gửi
  if (millis() - lastDhtRead >= 1000) {
    lastDhtRead = millis();
    float t = dht.readTemperature();
    float h = dht.readHumidity();
    if (!isnan(t) && !isnan(h)) {
      temperature = t;
      humidity = h;
      dhtValid = true;
      updateLCD();
      updatePump();
    } else {
      Serial.println("DHT22 doc loi (NaN), dung gia tri cu");
    }
  }

  // Đọc cảm biến gas mỗi 200ms
  if (millis() - lastGasRead >= 200) {
    lastGasRead = millis();
    updateGas();
  }

  handleBuzzer();

  // [MỚI] Gửi toàn bộ dữ liệu lên web mỗi 2 giây
  if (millis() - lastPub >= PUBLISH_INTERVAL) {
    lastPub = millis();
    publishAll();
  }

  // Cập nhật OLED mỗi 500ms
  if (millis() - lastOled >= 500) {
    lastOled = millis();
    updateOLED();
  }

  // Quét thẻ RFID
  if (rfid.PICC_IsNewCardPresent() && rfid.PICC_ReadCardSerial()) {
    if (millis() - lastCardTime > 1000) {
      lastCardTime = millis();
      handleCard();
    }
    rfid.PICC_HaltA();
    rfid.PCD_StopCrypto1();
  }
}
