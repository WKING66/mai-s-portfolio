from cryptography.fernet import Fernet
from pydantic import SecretStr


def encrypt_provider_key(encryption_key: SecretStr, value: SecretStr) -> str:
    # 使用部署密钥加密，数据库和响应都不保存明文供应商密钥。
    return (
        Fernet(encryption_key.get_secret_value())
        .encrypt(value.get_secret_value().encode())
        .decode()
    )


def decrypt_provider_key(encryption_key: SecretStr, ciphertext: str) -> SecretStr:
    cipher = Fernet(encryption_key.get_secret_value())
    return SecretStr(cipher.decrypt(ciphertext).decode())
