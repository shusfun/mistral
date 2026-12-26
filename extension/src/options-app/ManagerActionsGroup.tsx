import {
  Button,
  IconExternalLink,
  SettingGroup,
  SettingRow,
  TextInput,
} from "@shared/design-system";
import { DEFAULT_LOCAL_URL } from "../types";

export function ManagerActionsGroup({
  offline,
  localUrl,
  savedLocalUrl,
  savingEndpoint,
  en,
  onChangeLocalUrl,
  onSaveEndpoint,
  onOpenRoute,
}: {
  offline: boolean;
  localUrl: string;
  savedLocalUrl: string;
  savingEndpoint: boolean;
  en: boolean;
  onChangeLocalUrl: (value: string) => void;
  onSaveEndpoint: () => void;
  onOpenRoute: (route: string) => void;
}) {
  return (
    <SettingGroup
      title={en ? "Managed in mistral" : "在 mistral 中管理"}
      description={
        offline
          ? en
            ? "Start mistral first to open these pages."
            : "请先启动 mistral，再打开以下管理页。"
          : undefined
      }
    >
      <SettingRow
        title={en ? "Models, channels and route order" : "模型、渠道与路由顺序"}
        description={
          en
            ? "Local deployments, cloud channels and keys, route order."
            : "本地模型部署、云端渠道与密钥、路由顺序。"
        }
      >
        <Button
          size="sm"
          disabled={offline}
          icon={<IconExternalLink size={13} />}
          onClick={() => onOpenRoute("channels")}
        >
          {en ? "Open" : "打开"}
        </Button>
      </SettingRow>
      <SettingRow
        title={
          en ? "Dictionaries, revisions and cache" : "词库、修订与翻译缓存"
        }
        description={
          en
            ? "Shared across sites: dictionary packs, your revisions, cached translations."
            : "跨网站共用：离线词库包、你的修订、已缓存的译文。"
        }
      >
        <Button
          size="sm"
          disabled={offline}
          icon={<IconExternalLink size={13} />}
          onClick={() => onOpenRoute("cache")}
        >
          {en ? "Open" : "打开"}
        </Button>
      </SettingRow>
      <SettingRow
        title={en ? "Loopback address" : "本机回环地址"}
        description={
          en
            ? "Only change this if mistral runs on another port."
            : "仅当 mistral 换了端口时才需要修改。"
        }
        controlWidth="wide"
      >
        <TextInput
          value={localUrl}
          onValueInput={onChangeLocalUrl}
          placeholder={DEFAULT_LOCAL_URL}
        />
        {localUrl.trim() !== savedLocalUrl ? (
          <Button
            size="sm"
            variant="primary"
            busy={savingEndpoint}
            onClick={onSaveEndpoint}
          >
            {en ? "Save" : "保存"}
          </Button>
        ) : null}
      </SettingRow>
    </SettingGroup>
  );
}
