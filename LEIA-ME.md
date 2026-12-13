# Barbearia Júnior — site de agendamento

Site + painel + banco de dados (SQLite). Sem dependências: só precisa de Node 22.5 ou mais novo.

## Rodar no computador (teste)
    ADMIN_PASSWORD='sua-senha' npm start
    Site:   http://localhost:3000
    Painel: http://localhost:3000/admin

## Publicar (Render.com) — passo a passo
1. Crie uma conta em https://github.com e um repositório PRIVADO chamado barbearia-junior.
   Envie todos os arquivos desta pasta (botão "Add file > Upload files"). A pasta `data` não deve ir.
2. Crie uma conta em https://render.com (entrar com o GitHub é o mais fácil).
3. Clique em New + > Blueprint, escolha o repositório barbearia-junior e confirme.
4. Quando pedir ADMIN_PASSWORD, digite a senha do painel.
5. Aguarde o deploy (3 a 5 minutos). O endereço aparece no topo, no formato
   https://barbearia-junior.onrender.com
6. Teste: abra o endereço, faça um agendamento; abra /admin, entre com a senha e confirme.
7. Coloque o endereço na bio do Instagram.

### Importante sobre o banco de dados
O banco fica no disco do servidor. No plano gratuito do Render o disco é apagado a cada
reinício, e os agendamentos se perderiam. Por isso o render.yaml usa o plano "starter"
(cerca de US$ 7/mês) com disco persistente de 1 GB em /var/data. Sem disco persistente
não use em produção.

## Segurança
- A senha NÃO está no código: fica só na variável ADMIN_PASSWORD do servidor.
- Sessão do painel por cookie HttpOnly (12 h), limite de tentativas de login.
- Para trocar a senha: altere ADMIN_PASSWORD no painel do Render e reinicie.

## Regras do sistema
- Horários a cada 45 min, das 08:00 às 19:00 (último início 17:45). Dá para mudar no painel.
- Um horário não pode ser reservado duas vezes (garantido pelo banco).
- Cliente cancela pelo site com telefone + código de 6 dígitos mostrado ao agendar.
- Confirmação: o cliente envia mensagem pronta no Instagram @junior_barbeiro_001.
